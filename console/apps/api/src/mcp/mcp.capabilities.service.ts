// Reads what is switched on for the owner of an AI app's token at `tools/list` time (E64.20, #1523): the facts behind the capability
// sentence of `run_goal` and `task_run` (mcp.capabilities.ts). Every read fails closed: an error, a missing service or an unknown user leaves
// that capability out, so the description names less, never more.
//
// The services are found once the app is up (`onModuleInit`, a non-strict lookup), not imported by the MCP module: importing their modules
// there would load them, and register their error codes, before the rest of the app, which reorders the served OpenAPI document.
import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import type { ConnectedAppsService } from '../connected-apps/connected-apps.service';
import type { AgentFilesService } from '../agent-files/agent-files.service';
import { capabilitiesOf } from '../connections/connection-view';
import { groupsOf } from '../connections/connections.constants';
import { PrismaService } from '../prisma/prisma.service';
import type { WebSearchService } from '../web-search/web-search.service';
import { BROWSER_ONLY, type OwnerCapabilities } from './mcp.capabilities';

/** What the reads use; each one optional (a slice that is off has no web search). */
export interface McpCapabilitiesDeps {
  prisma?: Pick<PrismaService, 'forUser'>;
  webSearch?: Pick<WebSearchService, 'system' | 'userSettings' | 'candidates'>;
  agentFiles?: Pick<AgentFilesService, 'available'>;
  apps?: Pick<ConnectedAppsService, 'limits'>;
}

/** Whether the owner can place calls now (E64: the voice feature's switches and the app's limit). Bound by the voice feature at startup. */
export type PhoneCallsCheck = (userId: string, orgId: string | null, clientId: string | null) => Promise<boolean>;

let phoneCheck: PhoneCallsCheck | null = null;

/**
 * Binds the phone-call check (E64.10 / E64.21 bind it once calls exist); `null` unbinds it. Until then `phone` is false and no description
 * mentions calls. A module-level port, like `bindScopeFeatureCheck`, so the voice feature needs no import of the MCP module.
 */
export function bindPhoneCallsCheck(fn: PhoneCallsCheck | null): void {
  phoneCheck = fn;
}

/** Reads what is switched on for the owner of an app's token, at `tools/list` time. */
@Injectable()
export class McpCapabilitiesService implements OnModuleInit {
  private readonly log = new Logger('McpCapabilities');
  private deps: McpCapabilitiesDeps;

  constructor(@Optional() prisma?: PrismaService, @Optional() private readonly moduleRef?: ModuleRef) {
    this.deps = { prisma };
  }

  /** A service over the given reads (tests). */
  static with(deps: McpCapabilitiesDeps): McpCapabilitiesService {
    const s = new McpCapabilitiesService();
    s.deps = { ...deps };
    return s;
  }

  onModuleInit(): void {
    if (!this.moduleRef) return;
    const find = <T>(token: unknown): T | undefined => {
      try {
        return this.moduleRef!.get(token as never, { strict: false }) as T;
      } catch {
        return undefined;
      }
    };
    // Loaded here, after every module (see the header); the pattern of `ai.slice.ts`.
    const web = require('../web-search/web-search.service') as typeof import('../web-search/web-search.service');
    const files = require('../agent-files/agent-files.service') as typeof import('../agent-files/agent-files.service');
    const apps = require('../connected-apps/connected-apps.service') as typeof import('../connected-apps/connected-apps.service');
    this.deps = { ...this.deps, webSearch: find(web.WebSearchService), agentFiles: find(files.AgentFilesService), apps: find(apps.ConnectedAppsService) };
  }

  private get prisma() {
    return this.deps.prisma;
  }
  private get webSearch() {
    return this.deps.webSearch;
  }
  private get agentFiles() {
    return this.deps.agentFiles;
  }
  private get apps() {
    return this.deps.apps;
  }

  /** The capabilities of `userId` through the app `clientId` (null: no app limits apply). Never throws. */
  async of(userId: string | undefined, orgId: string | null, clientId: string | null): Promise<OwnerCapabilities> {
    if (!userId) return { ...BROWSER_ONLY };
    const limits = clientId && this.apps ? await this.apps.limits(userId, clientId).catch(() => null) : null;
    const [accounts, files, webSearch, ownerPhone] = await Promise.all([
      limits && limits.allowConnections !== true ? Promise.resolve(NO_ACCOUNTS) : this.accounts(userId),
      limits && limits.allowFiles === false ? Promise.resolve(false) : this.files(),
      limits && limits.allowWebSearch === false ? Promise.resolve(false) : this.web(userId, orgId),
      // An app whose limits cannot be read: no phone (fail closed). Otherwise the owner's half of the rule (the voice feature's check).
      clientId && !limits ? Promise.resolve(false) : this.phone(userId, orgId, clientId),
    ]);
    // The app's half (E64.21, #1524): `allowCalls`, off by default. Off while the owner's phone is on: the description names the switch.
    const appCalls = limits ? limits.allowCalls === true : true;
    const phone = ownerPhone && appCalls;
    return { browser: true, ...accounts, files, webSearch, phone, ...(ownerPhone && !appCalls ? { phoneOffForApp: true } : {}) };
  }

  private async accounts(userId: string): Promise<Pick<OwnerCapabilities, 'mail' | 'calendar' | 'documents'>> {
    if (!this.prisma) return NO_ACCOUNTS;
    try {
      const rows = await this.prisma.forUser({ userId }).connection.findMany({ where: { userId, status: 'active' }, select: { capabilities: true } });
      const groups = new Set(rows.flatMap((r) => groupsOf(capabilitiesOf(r))));
      return { mail: groups.has('mail'), calendar: groups.has('calendar'), documents: groups.has('docs') };
    } catch (e) {
      this.log.warn(`connected accounts could not be read (${e instanceof Error ? e.name : 'error'}): left out of the description`);
      return NO_ACCOUNTS;
    }
  }

  private async files(): Promise<boolean> {
    try {
      return (await this.agentFiles?.available()) === true;
    } catch {
      return false;
    }
  }

  private async web(userId: string, orgId: string | null): Promise<boolean> {
    if (!this.webSearch) return false;
    try {
      const [s, user] = await Promise.all([this.webSearch.system(), this.webSearch.userSettings(userId)]);
      if (!s.enabled || !user.enabled) return false;
      return (await this.webSearch.candidates({ userId, orgId }, s, user)).length > 0;
    } catch {
      return false;
    }
  }

  private async phone(userId: string, orgId: string | null, clientId: string | null): Promise<boolean> {
    const check = phoneCheck;
    if (!check) return false;
    try {
      return (await check(userId, orgId, clientId)) === true;
    } catch {
      return false;
    }
  }
}

const NO_ACCOUNTS: Pick<OwnerCapabilities, 'mail' | 'calendar' | 'documents'> = { mail: false, calendar: false, documents: false };
