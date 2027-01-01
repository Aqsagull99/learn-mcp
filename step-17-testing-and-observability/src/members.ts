import type { Auth } from "./auth";
import type { TenantContext } from "./tenant";
import { ToolInputError } from "./tool-helpers";

/**
 * Members and invitations, written through Better Auth's database adapter.
 *
 * The organization plugin's own endpoints (invite, remove, accept) expect a
 * signed-in browser session, not the connector's OAuth token, and they stay
 * closed over HTTP (src/auth.ts). So the tools use the plugin's tables
 * directly, always for the caller's company from the tenant context, and the
 * tools check the caller's admin role themselves before calling these.
 */

export type AuthAdapter = Awaited<Auth["$context"]>["adapter"];

// An invitation link works for a week; inviting again renews it.
const INVITATION_DAYS = 7;

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}
interface UserRow {
  id: string;
  email: string;
  emailVerified: boolean;
  name: string;
}
export interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  status: string;
  expiresAt: Date;
  inviterId: string;
}

const normalize = (email: string) => email.trim().toLowerCase();

/** The member row for one user in the caller's company, if any. */
async function memberIn(adapter: AuthAdapter, orgId: string, userId: string) {
  return adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });
}

/**
 * Invites an email to the caller's company with a role, or renews the pending
 * invitation for that email. Returns the invitation; the admin shares the link.
 */
export async function inviteMember(
  ctx: TenantContext,
  adapter: AuthAdapter,
  input: { email: string; role: "admin" | "member" },
): Promise<{ invitation: InvitationRow; renewed: boolean }> {
  const email = normalize(input.email);
  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (user && (await memberIn(adapter, ctx.orgId, user.id))) {
    throw new ToolInputError(`${email} is already a member of your company. Nothing was sent.`);
  }

  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const pending = await adapter.findOne<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
  });
  if (pending) {
    const invitation = await adapter.update<InvitationRow>({
      model: "invitation",
      where: [{ field: "id", value: pending.id }],
      update: { role: input.role, expiresAt, inviterId: ctx.userId },
    });
    return { invitation: invitation ?? { ...pending, role: input.role, expiresAt }, renewed: true };
  }

  const invitation = await adapter.create<Omit<InvitationRow, "id"> & { createdAt: Date }, InvitationRow>({
    model: "invitation",
    data: { organizationId: ctx.orgId, email, role: input.role, status: "pending", expiresAt, inviterId: ctx.userId, createdAt: new Date() },
  });
  return { invitation, renewed: false };
}

/** Finds the member remove_member would remove, changing nothing, so the user can be asked first. */
export async function memberToRemove(ctx: TenantContext, adapter: AuthAdapter, emailInput: string) {
  const email = normalize(emailInput);
  // The same reply whether the person exists elsewhere or nowhere (book lesson 19.10).
  const notHere = new ToolInputError("No member of your company has that email. Check it with list_company_members.");

  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) throw notHere;
  if (user.id === ctx.userId) {
    throw new ToolInputError("You can't remove yourself. Ask another admin of your company to do it.");
  }
  const member = await memberIn(adapter, ctx.orgId, user.id);
  if (!member) throw notHere;
  return { email, user, member };
}

/**
 * Removes a member of the caller's company by email. Their next call with any
 * token for this company is refused, because the tenant module reads the
 * membership table on every request; their refresh tokens, access tokens and
 * consents for this company are deleted too, so no new token can be made.
 */
export async function removeMember(ctx: TenantContext, adapter: AuthAdapter, emailInput: string): Promise<{ email: string; role: string }> {
  const { email, user, member } = await memberToRemove(ctx, adapter, emailInput);
  await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
  // Only this company's grants: the person may still belong to other companies.
  const theirs = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  // The invitations they sent for this company stop working too (accepting one also checks the inviter again).
  await adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "inviterId", value: user.id },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
    await adapter.deleteMany({ model, where: theirs });
  }
  return { email, role: member.role };
}

/** Why an invitation can't be accepted, as the invitee sees it. */
export class InvitationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404,
  ) {
    super(message);
  }
}

/**
 * Accepts an invitation for the signed-in user. The server sends no email, so
 * it can't prove who owns an address itself: it accepts only when the user's
 * email matches the invitation and is already verified (TENANCY.md, section 5).
 */
export async function acceptInvitation(
  adapter: AuthAdapter,
  user: { id: string; email: string; emailVerified: boolean },
  invitationId: string,
): Promise<{ organizationId: string; companyName: string; role: string }> {
  // One reply for every invitation that isn't this user's to accept, so the
  // page doesn't tell anyone whether an id exists or whose it is.
  const notYours = new InvitationError("This invitation isn't valid for your account. Ask your admin for a new one.", 404);

  const invitation = await adapter.findOne<InvitationRow>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
  if (!invitation || normalize(invitation.email) !== normalize(user.email)) throw notYours;
  if (invitation.status !== "pending" || new Date(invitation.expiresAt).getTime() < Date.now()) throw notYours;
  if (!user.emailVerified) {
    throw new InvitationError(
      "Your email address isn't verified, and this server sends no email, so it can't accept the invitation. Ask your admin to have your email verified.",
      403,
    );
  }

  // Authority at run time: the link may be a week old, so the person who sent it must still be an admin now.
  const inviter = await memberIn(adapter, invitation.organizationId, invitation.inviterId);
  if (!inviter?.role.split(",").some((role) => role.trim() === "admin")) throw notYours;

  const company = await adapter.findOne<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", value: invitation.organizationId }],
  });
  if (!company) throw notYours;

  if (!(await memberIn(adapter, invitation.organizationId, user.id))) {
    await adapter.create({
      model: "member",
      data: { organizationId: invitation.organizationId, userId: user.id, role: invitation.role, createdAt: new Date() },
    });
  }
  await adapter.update({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: "accepted" } });
  return { organizationId: company.id, companyName: company.name, role: invitation.role };
}
