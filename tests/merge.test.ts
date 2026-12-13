import { t } from "../src/i18n";
import { expect, it, vi } from "vitest";
import { MergeProviders } from "../src/mergeProviders";
import { suggestMerge } from "../src/markdownMerge";

it("Dashboard Hub integration rewrites only conflicting Timeline text using the selected provider", async () => {
  const hub = new MergeProviders();
  const signal = new AbortController().signal;
  const provider = {
    id: "llm-hub", name: "LLM Hub", protocolVersion: 1,
    listModels: async () => [{ id: "text", capabilities: { text: true } }],
    getDefaultModel: async () => "text",
    rewriteText: async ({ content }: { content: string }) => {
      expect(JSON.parse(content)).toEqual({ base: "meeting", local: "early meeting", remote: "meeting today" });
      return JSON.stringify({ merged: "early meeting today" });
    },
  };
  const old = hub.registerIntegration({ ...provider });
  const remove = hub.registerIntegration(provider);
  old();
  const day = (body: string) => "---\nsource: timeline:private\n---\n\n2026-12-12T00:00:00.000Z\nid: one\n\n" + body + "\n";
  const base = day("meeting"), remote = day("meeting today");
  const result = await suggestMerge(day("early meeting"), remote, base, remote, "file", s => s,
    async url => url.endsWith("alt=media") ? base : JSON.stringify({ revisions: [{ id: "old", md5Checksum: base }] }),
    prompt => hub.generate("", prompt, signal));
  expect(result.content).toBe(day("early meeting today"));
  expect(result.automatic).toBe(true);
  remove();
  await expect(hub.generate("", "text", signal)).rejects.toThrow("provider");
});

it("never sends content without a matching Drive revision", async () => {
  await expect(suggestMerge("ours", "theirs", "base", "theirs", "file", s => s,
    async () => "{}", async () => { throw new Error("unexpected AI call"); })).rejects.toThrow("Manual");
});

it("labels and provider errors follow Obsidian language changes", async () => {
  let locale = "ja-JP";
  vi.stubGlobal("window", { moment: { locale: () => locale } });
  try {
    const hub = new MergeProviders();
    expect(t("merge.suggest")).toBe("マージ案を作成");
    await expect(hub.generate("", "", new AbortController().signal)).rejects.toThrow("プロバイダー");
    locale = "en";
    expect(t("merge.suggest")).toBe("Suggest merge");
    await expect(hub.generate("", "", new AbortController().signal)).rejects.toThrow("provider");
  } finally {
    vi.unstubAllGlobals();
  }
});
