import { describe, expect, it } from "vitest";
import { numberFor, readRecordId, recordId } from "../record-id";

const providerId = "@example/crm-provider-one";
const origin = { providerId, workspaceId: "Ws:%/ Ä" };

describe("CRM record ids", () => {
  it.each([origin.workspaceId, null])("preserves case and punctuation in workspace %j", (workspaceId) => {
    const source = { providerId, workspaceId };
    const id = "Ab:%/ éZ";
    const text = recordId(source, id);
    expect(text).toBe(`crm:%40example%2Fcrm-provider-one:${workspaceId ? "Ws%3A%25%2F%20%C3%84" : ""}:Ab%3A%25%2F%20%C3%A9Z`);
    expect(text).toMatch(/^[!-~]+$/);
    expect(readRecordId(text)).toEqual({ ...source, id });
    expect(numberFor(source, readRecordId(text))).toBe(id);
  });

  it.each([
    "", "7", "crm", "crm:p:7", "CRM:p::7", "crm:p::7:", "crm::w:7", "crm:p:w:",
    "crm:%20:w:7", "crm:p:%09:7", "crm:p:w:%20", "crm:p:w:7 ", "crm:p:w:7\n",
    "crm:p:w:é", "crm:p:w:a/b", "crm:p:w:%2f", "crm:p:w:%37", "crm:%70:w:7",
    "crm:p:%77:7", "crm:%:w:7", "crm:p:%0:7", "crm:p:w:%GG", "crm:p:w:%FF",
  ])("rejects malformed text %j", (value) => {
    expect(() => readRecordId(value)).toThrow(new Error("This is not an id from the CRM tools. Search for the record first."));
  });

  it.each([null, undefined, 7, "", " \t", "id-\ud800"])("rejects unusable record id %j", (id) => {
    expect(() => recordId(origin, id as string)).toThrow("The CRM returned an unusable record id.");
  });

  it("compares both fields exactly", () => {
    const record = readRecordId(recordId(origin, "7"));
    for (const other of [
      { ...origin, providerId: providerId.toUpperCase() },
      { ...origin, workspaceId: origin.workspaceId.toLowerCase() },
      { ...origin, workspaceId: null },
    ]) {
      expect(() => numberFor(other, record)).toThrow("another CRM or workspace");
    }
  });

  it("fits a package name and two UUIDs in fewer than 512 characters", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const id = "22222222-2222-4222-8222-222222222222";
    expect(recordId({ providerId, workspaceId }, id).length).toBeLessThan(512);
  });
});
