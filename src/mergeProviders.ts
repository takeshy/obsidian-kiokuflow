import { t } from "./i18n";
import type { EventRef, Plugin } from "obsidian";
import { mergeInstruction } from "./markdownMerge";

// Dashboard Hub v1. Use its text-only rewrite capability, without Vault tools.
interface Provider {
  protocolVersion: number;
  id: string;
  name: string;
  getDefaultModel(): Promise<string | null>;
  listModels(): Promise<{ id: string; capabilities: { text: boolean } }[]>;
  rewriteText(request: { modelId: string; instruction: string; content: string; context: "memo"; abortSignal: AbortSignal }): Promise<string>;
}

export class MergeProviderError extends Error {}

export class MergeProviders {
  readonly providers = new Map<string, Provider>();

  registerIntegration(provider: Provider) {
    if (provider?.protocolVersion === 1 && provider.id && typeof provider.rewriteText === "function"
        && typeof provider.listModels === "function" && typeof provider.getDefaultModel === "function") {
      this.providers.set(provider.id, provider);
    }
    return () => this.remove(provider.id, provider);
  }

  private remove(id: string, provider: Provider) {
    if (this.providers.get(id) === provider) this.providers.delete(id);
  }

  listen(plugin: Plugin) {
    const workspace = plugin.app.workspace as unknown as {
      on(event: "dashboard-hub:register-integration", fn: (provider: Provider) => void): EventRef;
      on(event: "dashboard-hub:unregister-integration", fn: (request: { id: string; integration: Provider }) => void): EventRef;
      trigger(event: "dashboard-hub:ready", listener: MergeProviders): void;
    };
    plugin.registerEvent(workspace.on("dashboard-hub:register-integration", provider => this.registerIntegration(provider)));
    plugin.registerEvent(workspace.on("dashboard-hub:unregister-integration", request => this.remove(request.id, request.integration)));
    workspace.trigger("dashboard-hub:ready", this);
    plugin.register(() => this.providers.clear());
  }

  async generate(id: string, content: string, abortSignal: AbortSignal) {
    const provider = id ? this.providers.get(id) : this.providers.size === 1 ? [...this.providers.values()][0] : undefined;
    if (!provider) throw new MergeProviderError(t("merge.missingProvider"));
    const modelId = await provider.getDefaultModel();
    if (!modelId || !(await provider.listModels()).some(m => m.id === modelId && m.capabilities.text)) {
      throw new MergeProviderError(t("merge.missingModel", { name: provider.name }));
    }
    abortSignal.throwIfAborted();
    return provider.rewriteText({ modelId, instruction: mergeInstruction, content, context: "memo", abortSignal });
  }
}
