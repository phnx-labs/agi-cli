import { ALL_AGENT_IDS } from '../agents.js';
import { loadLedger, spendForDay, spendForProject, spendForAgentDay, localDay } from './ledger.js';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import { isRecord, type AgentId, type BudgetConfig } from '../types.js';
import { getUserAgentsDir, readMeta, updateMeta } from '../state.js';

function coerceBudget(raw: unknown): BudgetConfig {
  if (!isRecord(raw)) return {};
  const out: BudgetConfig = {};
  if (typeof raw.currency === 'string') out.currency = raw.currency;
  if (typeof raw.per_run === 'number' && raw.per_run >= 0) out.per_run = raw.per_run;
  if (typeof raw.per_day === 'number' && raw.per_day >= 0) out.per_day = raw.per_day;
  if (typeof raw.per_project === 'number' && raw.per_project >= 0) out.per_project = raw.per_project;
  if (raw.on_exceed === 'block' || raw.on_exceed === 'warn') out.on_exceed = raw.on_exceed;
  if (typeof raw.require_confirm_over === 'number' && raw.require_confirm_over >= 0) {
    out.require_confirm_over = raw.require_confirm_over;
  }
  if (isRecord(raw.per_agent)) {
    const perAgent: Partial<Record<AgentId, number>> = {};
    for (const [k, v] of Object.entries(raw.per_agent)) {
      if (typeof v === 'number' && v >= 0) perAgent[k as AgentId] = v;
    }
    if (Object.keys(perAgent).length > 0) out.per_agent = perAgent;
  }
  return out;
}

function mergeBudget(base: BudgetConfig, over: BudgetConfig): BudgetConfig {
  const merged: BudgetConfig = { ...base, ...stripUndefined(over) };
  if (base.per_agent || over.per_agent) {
    merged.per_agent = { ...(base.per_agent ?? {}), ...(over.per_agent ?? {}) };
  }
  return merged;
}

function stripUndefined(cfg: BudgetConfig): BudgetConfig {
  const out: BudgetConfig = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

function getProjectBudgets(startPath: string): BudgetConfig[] {

  const configs: BudgetConfig[] = [];
  let dir = path.resolve(startPath);
  const userAgentsYaml = path.join(getUserAgentsDir(), 'agents.yaml');

  while (dir !== path.dirname(dir)) {
    const manifestPath = path.join(dir, 'agents.yaml');
    if (manifestPath !== userAgentsYaml && fs.existsSync(manifestPath)) {
      try {
        const parsed = yaml.parse(fs.readFileSync(manifestPath, 'utf-8'));
        if (isRecord(parsed) && parsed.budget !== undefined) {
          configs.push(coerceBudget(parsed.budget));
        }
      } catch {
      }
    }
    dir = path.dirname(dir);
  }
  return configs.reverse();
}

export function resolveBudgetConfig(cwd: string = process.cwd()): BudgetConfig {
  const userBudget = coerceBudget(readMeta().budget);
  let merged = userBudget;
  for (const projectBudget of getProjectBudgets(cwd)) {
    merged = mergeBudget(merged, projectBudget);
  }

  if (merged.on_exceed === undefined) merged.on_exceed = 'block';
  return merged;
}

export function hasAnyCap(cfg: BudgetConfig): boolean {
  return (
    cfg.per_run !== undefined ||
    cfg.per_day !== undefined ||
    cfg.per_project !== undefined ||
    (cfg.per_agent !== undefined && Object.keys(cfg.per_agent).length > 0)
  );
}

export function validateBudgetCap(cap: string): void {
  if (['per_run', 'per_day', 'per_project', 'on_exceed', 'require_confirm_over'].includes(cap)) return;
  if (cap.startsWith('per_agent.') && ALL_AGENT_IDS.includes(cap.slice(10) as AgentId)) return;
  throw new Error(`Unknown budget cap '${cap}'. Use per_run, per_day, per_project, per_agent.<agent>, on_exceed or require_confirm_over.`);
}

export function parseBudgetAmount(cap: string, raw: string): number | 'block' | 'warn' {
  validateBudgetCap(cap);
  if (cap === 'on_exceed') {
    if (raw !== 'block' && raw !== 'warn') throw new Error("on_exceed must be 'block' or 'warn'.");
    return raw;
  }
  const value = Number(raw.replace(/^\$/, ''));
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid amount '${raw}'. Use a non-negative number.`);
  return value;
}

export function getBudgetValue(cap: string, cwd?: string): unknown {
  validateBudgetCap(cap);
  const cfg = resolveBudgetConfig(cwd);
  return cap.startsWith('per_agent.') ? cfg.per_agent?.[cap.slice(10) as AgentId] : cfg[cap as keyof BudgetConfig];
}

export function setBudgetValue(cap: string, value: unknown): void {
  validateBudgetCap(cap);
  updateMeta((meta) => {
    const budget = { ...meta.budget };
    const target = cap.startsWith('per_agent.') ? (budget.per_agent = { ...budget.per_agent }) : budget;
    const key = cap.startsWith('per_agent.') ? cap.slice(10) : cap;
    if (value === undefined) delete (target as Record<string, unknown>)[key];
    else (target as Record<string, unknown>)[key] = value;
    return { ...meta, budget };
  });
}

export function budgetSnapshot(cwd = process.cwd()) {
  const config = resolveBudgetConfig(cwd);
  const ledger = loadLedger();
  const day = localDay();
  const perAgentSpend: Record<string, number> = {};
  for (const agent of Object.keys(config.per_agent ?? {})) perAgentSpend[agent] = spendForAgentDay(agent, day, ledger);
  return { config, daySpend: spendForDay(day, ledger), projectSpend: spendForProject(cwd, ledger), perAgentSpend };
}
