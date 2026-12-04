import { CentralOrchestrator } from './CentralOrchestrator.js';
import { GeminiProvider } from '../providers/GeminiProvider.js';
import { AnthropicProvider } from '../providers/AnthropicProvider.js';
import { getAIConfig, ModelCandidate } from '../providers/modelConfig.js';
import type { ModelProvider } from '../providers/types.js';

let instance: CentralOrchestrator | null = null;
let providers: Map<string, ModelProvider> | null = null;

function getProviders(): Map<string, ModelProvider> {
  if (!providers) {
    providers = new Map<string, ModelProvider>([
      ['gemini', new GeminiProvider()],
      ['anthropic', new AnthropicProvider()]
    ]);
  }
  return providers;
}

/** Process-wide orchestrator wired to the real providers. */
export function getOrchestrator(): CentralOrchestrator {
  if (!instance) instance = new CentralOrchestrator({ providers: getProviders() });
  return instance;
}

export interface ModelVerificationReport {
  provider: string;
  configured: boolean;
  reachable: boolean;
  error?: string;
  models: Array<{ model: string; tasks: string[]; served: boolean | null }>;
}

/**
 * Checks every configured model identifier against what each provider actually serves.
 *
 * Model identifiers come from configuration and are never assumed valid: an identifier a
 * provider does not list is taken out of rotation (when `apply` is true) so it is skipped
 * instead of failing on every request. Run at boot (non-blocking) and by `npm run models:verify`.
 */
export async function verifyConfiguredModels(apply = true): Promise<ModelVerificationReport[]> {
  const config = getAIConfig();
  const wanted = new Map<string, Map<string, Set<string>>>();
  for (const [task, candidates] of Object.entries(config.routes) as Array<[string, ModelCandidate[]]>) {
    for (const candidate of candidates) {
      if (!wanted.has(candidate.provider)) wanted.set(candidate.provider, new Map());
      const models = wanted.get(candidate.provider)!;
      if (!models.has(candidate.model)) models.set(candidate.model, new Set());
      models.get(candidate.model)!.add(task);
    }
  }

  const reports: ModelVerificationReport[] = [];
  for (const [providerName, models] of wanted) {
    const provider = getProviders().get(providerName);
    const report: ModelVerificationReport = {
      provider: providerName,
      configured: Boolean(provider?.isConfigured()),
      reachable: false,
      models: [...models].map(([model, tasks]) => ({ model, tasks: [...tasks], served: null }))
    };
    if (provider && report.configured) {
      try {
        const served = new Set(await provider.listModels());
        report.reachable = true;
        for (const entry of report.models) {
          entry.served = served.has(entry.model);
          if (!entry.served && apply) getOrchestrator().router.markModelUnavailable(providerName, entry.model);
        }
      } catch (err: any) {
        report.error = String(err?.kind || err?.message || err).slice(0, 200);
      }
    }
    reports.push(report);
  }
  return reports;
}

export { CentralOrchestrator } from './CentralOrchestrator.js';
