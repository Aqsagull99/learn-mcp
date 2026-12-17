import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant";
import { DRAFT_TTL_MS, ownerOf, type UserState, userStateFor } from "../src/user-state";

// Each test gets its own made-up person, so its own UserState object.
const someone = (): TenantContext =>
  Object.freeze({ orgId: "org_alarm", userId: `user_${crypto.randomUUID()}`, role: "member", tier: "shared", requestId: "req_alarm" });

const HOUR = 60 * 60 * 1000;
const line = { product: "Green Tea", quantity: 2 };

/** Pretends the draft was last changed `ago` milliseconds ago, inside the object's own storage. */
const ageDraft = (stub: DurableObjectStub<UserState>, ago: number) =>
  runInDurableObject(stub, (_instance: UserState, state) => {
    state.storage.sql.exec("UPDATE draft SET updated_at = ? WHERE id = 1", Date.now() - ago);
  });

const alarmOf = (stub: DurableObjectStub<UserState>) => runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm());

describe("the draft clean-up alarm", () => {
  it("is set 24 hours after each change, and moved on by the next change", async () => {
    const person = someone();
    const stub = userStateFor(person);
    const before = Date.now();
    await stub.addToDraft(ownerOf(person), { customer: "Shop A", items: [line] });
    const first = await alarmOf(stub);
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await stub.addToDraft(ownerOf(person), { items: [line] });
    expect(await alarmOf(stub)).toBeGreaterThan(first ?? 0);
    // Viewing is not a change: the alarm stays where it was.
    const set = await alarmOf(stub);
    await stub.viewDraft(ownerOf(person));
    expect(await alarmOf(stub)).toBe(set);
  });

  it("deletes a draft nobody has changed for 24 hours", async () => {
    const person = someone();
    const stub = userStateFor(person);
    await stub.addToDraft(ownerOf(person), { customer: "Shop A", items: [line] });
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft(ownerOf(person))).toEqual({ customer: null, items: [], updatedAt: null });
    // Nothing left to clean, so no new alarm.
    expect(await alarmOf(stub)).toBeNull();
  });

  it("keeps a draft changed since the alarm was set, and waits for its new 24 hours", async () => {
    const person = someone();
    const stub = userStateFor(person);
    await stub.addToDraft(ownerOf(person), { customer: "Shop A", items: [line] });
    // Changed 23 hours ago: one hour of its day is left.
    await ageDraft(stub, DRAFT_TTL_MS - HOUR);

    // Runs the alarm now, as if it had come due early or been retried.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft(ownerOf(person))).items).toEqual([line]);
    const next = (await alarmOf(stub)) ?? 0;
    expect(next - Date.now()).toBeGreaterThan(HOUR - 60_000);
    expect(next - Date.now()).toBeLessThanOrEqual(HOUR);
  });

  it("leaves a draft that is being submitted, and looks again when the submit's hold ends", async () => {
    const person = someone();
    const stub = userStateFor(person);
    await stub.addToDraft(ownerOf(person), { customer: "Shop A", items: [line] });
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    const start = await stub.beginSubmit(ownerOf(person));
    expect(start.ok).toBe(true);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft(ownerOf(person))).items).toEqual([line]);
    expect(await alarmOf(stub)).toBeGreaterThan(Date.now());
  });

  it("does nothing, safely, when the draft was already cleared or submitted", async () => {
    const person = someone();
    const stub = userStateFor(person);
    await stub.addToDraft(ownerOf(person), { customer: "Shop A", items: [line] });
    await stub.clearDraft(ownerOf(person));

    // The alarm set by the add is still there; when it runs it finds no draft.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft(ownerOf(person))).toEqual({ customer: null, items: [], updatedAt: null });
    // Running it a second time changes nothing either (alarms can run more than once).
    await runInDurableObject(stub, (instance: UserState) => instance.alarm());
    expect(await alarmOf(stub)).toBeNull();
  });
});
