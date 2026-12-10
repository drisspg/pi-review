/** Keep terminal and background agents on the user's Pi launcher and saved model. */
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseReviewPassPurpose, type AnalysisKind } from "./analysis-types.js";

const localConfigPath = () => process.env.PI_REVIEW_LOCAL_CONFIG?.trim() || fileURLToPath(new URL("../.pi-review.local.json", import.meta.url));

export type PiModelRef = { provider: string; id: string };
/**
 * Machine-local Pi Review overrides. `model` is `provider/id` or an ordered list of them: the first
 * is requested, and any listed model is accepted (launchers may route one provider to another,
 * e.g. openai -> plugboard-codex). `models` is that list; `model` stays the first entry.
 * `reviewModel` runs the background analyses; `distillModel` (opt-in) rewrites a finished paired
 * review for readability. `activityLedgerPath` relocates the review activity ledger (e.g. into a notes vault).
 */
export type PiReviewLocalConfig = { piCommand?: string; model?: PiModelRef; models?: PiModelRef[]; reviewModels?: PiModelRef[]; distillModels?: PiModelRef[]; reviewFanout?: ReviewFanout; thinkingLevel?: string; activityLedgerPath?: string };

/**
 * Independent discovery passes per side of the paired review. Pass 1 uses `reviewModel` and later
 * verifies/synthesizes; pass N >= 2 uses `extraPassModels[(N - 2) % length]`, else `reviewModel`.
 * At `deadlineMinutes` unfinished passes are aborted and the review continues with the finished ones.
 * An extra pass accepts only its one listed model, never a launcher-routed substitute.
 */
export type ReviewFanout = { general: number; focus: number; deadlineMinutes?: number; extraPassModels?: PiModelRef[] };
const MAX_REVIEW_PASSES = 5;
/**
 * Three passes per side, aborted at 15 minutes. A configured `reviewFanout` fills missing fields from
 * this, except that a single pair (`{ "general": 1, "focus": 1 }`) gets no deadline unless it sets one.
 */
export const DEFAULT_REVIEW_FANOUT: Readonly<ReviewFanout> = Object.freeze({ general: 3, focus: 3, deadlineMinutes: 15 });

/** The fan-out a paired review runs with: the configured one, else the default. */
export function reviewFanoutFor(local = readPiReviewLocalConfig()): Readonly<ReviewFanout> {
  return local.reviewFanout ?? DEFAULT_REVIEW_FANOUT;
}
const MAX_DEADLINE_MINUTES = 24 * 60;

/** Read this app checkout's optional machine-local config, never a reviewed PR's config. */
export function readPiReviewLocalConfig(configPath = localConfigPath()): PiReviewLocalConfig {
  let raw: string;
  try { raw = readFileSync(configPath, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config = JSON.parse(raw);
  const text = (key: string): string | undefined => {
    const value = config?.[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim()) throw new Error(`Expected non-empty string ${key} in ${configPath}`);
    return value.trim();
  };
  const result: PiReviewLocalConfig = {};
  const piCommand = text("piCommand");
  if (piCommand) result.piCommand = piCommand;
  const parseModel = (value: unknown): PiModelRef => {
    const model = typeof value === "string" ? value.trim() : "";
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) throw new Error(`Expected model as provider/id (or a list of them) in ${configPath}`);
    return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
  };
  const modelList = (raw: unknown): PiModelRef[] => {
    const models = (Array.isArray(raw) ? raw : [raw]).map(parseModel);
    if (!models.length) throw new Error(`Expected at least one model in ${configPath}`);
    return models;
  };
  if (config?.model !== undefined) {
    result.models = modelList(config.model);
    result.model = result.models[0];
  }
  if (config?.reviewModel !== undefined) result.reviewModels = modelList(config.reviewModel);
  if (config?.distillModel !== undefined) result.distillModels = modelList(config.distillModel);
  if (config?.reviewFanout !== undefined) {
    const fanout = config.reviewFanout;
    if (typeof fanout !== "object" || fanout == null || Array.isArray(fanout)) throw new Error(`Expected reviewFanout to be an object in ${configPath}`);
    const unknown = Object.keys(fanout).filter(key => !["general", "focus", "deadlineMinutes", "extraPassModels"].includes(key));
    if (unknown.length) throw new Error(`Unknown reviewFanout keys ${unknown.join(", ")} in ${configPath}`);
    const passes = (key: "general" | "focus"): number => {
      const value = fanout[key] === undefined ? DEFAULT_REVIEW_FANOUT[key] : fanout[key];
      if (!Number.isInteger(value) || value < 1 || value > MAX_REVIEW_PASSES) throw new Error(`Expected reviewFanout.${key} to be an integer from 1 to ${MAX_REVIEW_PASSES} in ${configPath}`);
      return value;
    };
    result.reviewFanout = { general: passes("general"), focus: passes("focus") };
    if (fanout.deadlineMinutes !== undefined) {
      if (typeof fanout.deadlineMinutes !== "number" || !(fanout.deadlineMinutes > 0) || fanout.deadlineMinutes > MAX_DEADLINE_MINUTES) throw new Error(`Expected reviewFanout.deadlineMinutes above 0 and at most ${MAX_DEADLINE_MINUTES} in ${configPath}`);
      result.reviewFanout.deadlineMinutes = fanout.deadlineMinutes;
    } else if (result.reviewFanout.general > 1 || result.reviewFanout.focus > 1) {
      result.reviewFanout.deadlineMinutes = DEFAULT_REVIEW_FANOUT.deadlineMinutes;
    }
    if (fanout.extraPassModels !== undefined) result.reviewFanout.extraPassModels = modelList(fanout.extraPassModels);
  }
  const thinkingLevel = text("thinkingLevel");
  if (thinkingLevel) result.thinkingLevel = thinkingLevel;
  const activityLedgerPath = text("activityLedgerPath");
  if (activityLedgerPath) result.activityLedgerPath = activityLedgerPath;
  return result;
}

export function readPiLauncherCommand(configPath = localConfigPath()): string | null {
  return readPiReviewLocalConfig(configPath).piCommand ?? null;
}

/** Resolve an installed Pi without selecting npm's project-local SDK binary. */
export function resolvePiTerminalCommand(pathValue = process.env.PATH): string {
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const directory of pathValue?.split(delimiter) ?? []) {
    if (directory.length === 0 || /(^|[\\/])node_modules[\\/]\.bin$/.test(directory)) continue;
    for (const name of names) {
      const candidate = resolve(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Continue to the next executable user installation.
      }
    }
  }
  return "pi";
}

/** Honor the authenticated launcher without sourcing interactive shell startup scripts. */
export function piLaunch(args: string[], env: NodeJS.ProcessEnv = process.env, localCommand = readPiLauncherCommand()): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const childEnv: NodeJS.ProcessEnv = { ...env, PATH: env.PATH?.split(delimiter).filter((directory) => !/(^|[\\/])node_modules[\\/]\.bin$/.test(directory)).join(delimiter) };
  delete childEnv.PI_SESSION_FILE;
  delete childEnv.PI_SESSION_ID;
  const command = env.PI_REVIEW_PI_COMMAND?.trim() || localCommand || env.PI_BIN?.trim() || resolvePiTerminalCommand(childEnv.PATH);
  return { command: command.startsWith("~/") ? resolve(homedir(), command.slice(2)) : command, args, env: childEnv };
}

/**
 * Background analysis purposes that use `reviewModel`: the paired review (its verification and
 * synthesis prompts run under these purposes too), the overview page (`flow-dag`) and its text explanation.
 */
const REVIEW_MODEL_PURPOSES: ReadonlySet<string> = new Set<Extract<AnalysisKind, "main-review" | "focus-review" | "explain"> | "flow-dag">(["main-review", "focus-review", "flow-dag", "explain"]);

/** The editor pass that rewrites a finished paired review; it uses `distillModel` and runs only when one is configured. */
export const REVIEW_DISTILL_PURPOSE = "review-distill";

/** Whether finished paired reviews get a readability pass (`distillModel` is set). */
export function reviewDistillEnabled(local = readPiReviewLocalConfig()): boolean {
  return (local.distillModels?.length ?? 0) > 0;
}

/** Acceptable models in preference order: the Pi Review list, else the single global default (empty = Pi decides). */
export function piModelCandidates(cwd = process.cwd(), purpose?: string, agentDir = getAgentDir(), local = readPiReviewLocalConfig()): PiModelRef[] {
  if (purpose === REVIEW_DISTILL_PURPOSE && local.distillModels?.length) return local.distillModels;
  const pass = purpose == null ? null : parseReviewPassPurpose(purpose);
  const extra = local.reviewFanout?.extraPassModels;
  if (pass != null && pass.index > 1 && extra?.length) return [extra[(pass.index - 2) % extra.length]];
  if (pass != null && REVIEW_MODEL_PURPOSES.has(pass.base) && local.reviewModels?.length) return local.reviewModels;
  if (local.models?.length) return local.models;
  const args = piModelArgs(cwd, agentDir, local);
  return args.length === 0 ? [] : [{ provider: args[1], id: args[3] }];
}

/** Pin the Pi Review override, else the global default, even when continuing an older session on another provider. */
export function piModelArgs(cwd = process.cwd(), agentDir = getAgentDir(), local = readPiReviewLocalConfig()): string[] {
  if (local.model) return ["--provider", local.model.provider, "--model", local.model.id];
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const errors = settings.drainErrors().filter((error) => error.scope === "global");
  if (errors.length) throw new Error(`Cannot read Pi settings: ${errors[0].error.message}`);
  const provider = settings.getDefaultProvider();
  const model = settings.getDefaultModel();
  if (!provider && !model) return [];
  if (!provider || !model) throw new Error("Set both defaultProvider and defaultModel in Pi settings before starting a review agent.");
  return ["--provider", provider, "--model", model];
}

const MODEL_QUALIFIERS = new Set(["preview", "latest", "mini", "nano", "lite", "pro", "max", "high", "low", "turbo", "fast"]);

/**
 * Short display name for a model id: its family word (`gemini-4-neon` -> "Neon"), the last
 * all-letter word after the vendor prefix that is not a qualifier like "preview"; else the id.
 */
export function modelDisplayName(id: string): string {
  const family = id.split("-").slice(1).reverse().find((part) => /^[a-z]+$/i.test(part) && !MODEL_QUALIFIERS.has(part.toLowerCase()));
  return family == null ? id : family[0].toUpperCase() + family.slice(1);
}

/** Display name of the model that `piModelArgs` pins; never throws: "Pi" when Pi picks its own default or config is unreadable. */
export function piModelLabel(cwd = process.cwd(), agentDir = getAgentDir(), local?: PiReviewLocalConfig): string {
  try {
    const args = piModelArgs(cwd, agentDir, local ?? readPiReviewLocalConfig());
    return args.length === 0 ? "Pi" : modelDisplayName(args[3]);
  } catch {
    return "Pi";
  }
}

/** Pi Review's machine-local thinking override applies to every agent and terminal. */
export function piThinkingLevel(fallback: string, local = readPiReviewLocalConfig()): string {
  return local.thinkingLevel ?? fallback;
}
