import { onboardingBotReader } from "./channels/http/onboarding-bot.js";
import {
  createChannelOperationTicketResolver,
  resolveChannelOperationIdentity,
} from "./channels/daemon/session-operation.js";
import { readChannelWorkflowRuns } from "./workflows/channel-status.js";
import { stopChannelWorkflowRuns } from "./workflows/channel-stop.js";
import { createHubApplication } from "./app.js";
import type { HubRuntimeOptions } from "./app.js";
import type { AuthServer } from "./auth/server.js";
import type { BillingRuntime } from "./billing/index.js";
import type { ConnectionResolver } from "./config/connections.js";
import type { Database } from "./db/types.js";
import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
} from "@clisbot/protocol/daemon-endpoints";
import type { ConnectionOffer } from "@clisbot/protocol/connection-offer";
import { reportFailure } from "./failures/index.js";
import { composeNotificationMailer } from "./invitations/index.js";
import { resolveRouteTenant } from "./projects/access.js";
import { capabilitiesFor } from "./auth/organization-policy.js";
import type { DaemonDispatchLifecycleOptions } from "./daemons/lifecycle.js";
import type { EntitlementsService } from "./entitlements/service.js";
import { OperatorConsole } from "./operator/console.js";
import { UsageDashboard } from "./usage/dashboard.js";
import { OrganizationResources } from "./organizations/resources.js";
import { OutputExecutorRegistry } from "./execution-capabilities/outputs.js";
import type {
  ProviderIntegrationRegistration,
  ProviderRegistration,
} from "./providers/registration.js";
import { createExecutionAuthority } from "./execution-authority/index.js";
import type { ExecutionAuthority } from "./execution-authority/index.js";
import {
  BillingForbiddenError,
  type ApplicationRuntime,
  type BillingCheckoutInput,
  type BillingOverviewView,
} from "./server/runtime.js";
import { ProjectDashboard } from "./projects/dashboard.js";
import { CompositionResources } from "./composition-resources.js";
import { TriggerDashboard } from "./triggers/dashboard.js";
import type {
  ProviderApplicationConfigurationChange,
  ProviderApplications,
} from "./provider-applications/index.js";
// COMPAT(clisbot-control-plane): the pino logger for the channel supervisor seam +
// the kill-switch the composition consults.
import { logger } from "./logger.js";
import { isChannelsEnabled } from "./channels/loader/channel-gate.js";
import { runtimeFile } from "./runtime-files.js";
import { ChannelStore } from "./db/channels.js";
import type { ChannelReplyServer } from "./channels/channel-reply.js";
import { AccessStore } from "./access/store.js";
import { assertChannelConfigurationDelegation } from "./access/delegation.js";
import { AccessLeaseRevocation } from "./managed-access/revocation.js";
import { AccessTicketService } from "./managed-access/tickets.js";
import { ManagementApi } from "./management-api/index.js";
import {
  loadChannelControlPlane,
  type ChannelControlPlaneSnapshot,
} from "./channels/control-plane.js";
import { createChannelSenderResolver } from "./channels/policy/sender-facts.js";
import type { ChannelSupervisor } from "./channels/supervisor/types.js";

export interface ApplicationCompositionOptions {
  database: Database | null;
  /** COMPAT(clisbot-control-plane): the database runtime handle, threaded to the channel supervisor. */
  databaseRuntime?: import("./db/runtime/index.js").DatabaseRuntime;
  /** COMPAT(clisbot-control-plane): the Hub data directory the channel plane owns. */
  hubDataDir?: string;
  auth: AuthServer | null;
  /** The composition root's single EntitlementsService; present whenever a database is. */
  entitlements: EntitlementsService | null;
  /** HOSTED only. Present when `readBillingConfig()` finds `STRIPE_SECRET_KEY`; null self-hosted. */
  billing: BillingRuntime | null;
  registrations?: readonly ProviderRegistration[];
  providerApplications?: ProviderApplications;
  publicBaseUrl?: string;
  daemonEnrollmentOrigin?: string;
  completionTokenSecret?: string;
  managedAccessLeaseDurationMs?: number;
  accessTickets?: AccessTicketService;
  accessLeaseRevocation?: AccessLeaseRevocation;
  testTriggerRoutes?: boolean;
  daemonConnectionForId?: DaemonDispatchLifecycleOptions["connectionForDaemon"];
  /** COMPAT(clisbot-control-plane): exclusive Slack Socket Mode ownership. */
  claimSlackInbound?: NonNullable<
    import("./channels/supervisor/types.js").ChannelSupervisorOptions["claimSlackInbound"]
  >;
  close(): Promise<void>;
}

export async function createApplicationRuntime(
  options: ApplicationCompositionOptions,
): Promise<ApplicationRuntime> {
  const resources = new CompositionResources();
  resources.own(() => options.close());
  try {
    return await createOwnedApplicationRuntime(options, resources);
  } catch (error) {
    await resources.close();
    throw error;
  }
}

async function createOwnedApplicationRuntime(
  options: ApplicationCompositionOptions,
  ownership: CompositionResources,
): Promise<ApplicationRuntime> {
  const { accessStore, accessTickets } = createManagedAccessServices(options);
  const registrations = options.registrations ?? [];
  const { connections, integrations, outputRegistry, requests, githubConfiguration } =
    createProviderRuntimeCatalog(registrations);
  const connectionsForOrganization = createConnectionsForOrganization(
    options.database,
    integrations,
  );
  const executionAuthority = createRuntimeExecutionAuthority(
    options.database,
    connectionsForOrganization,
    integrations,
  );
  let dispatchChannelWorkflow:
    | import("./channels/plane/types.js").ChannelPlaneDeps["dispatchWorkflow"]
    | undefined;
  let recoverChannelExecutions: ((ids: readonly string[]) => Promise<void>) | undefined;
  // The channel plane drives each Host over the connection that Host holds to
  // the Hub. The registry owning those sockets is built a step later
  // (`createHubApplication`), so the supervisor takes this late-bound view.
  let hostSessions: import("./daemons/protocol.js").DaemonSessionAccess | undefined;
  const channelSupervisor = await createChannelSupervisorAtComposition(
    options,
    accessStore,
    accessTickets,
    (input) => {
      if (dispatchChannelWorkflow === undefined) {
        return Promise.reject(new Error("channel workflow dispatcher is not started"));
      }
      return dispatchChannelWorkflow(input);
    },
    async (input) => {
      if (!options.database || !recoverChannelExecutions)
        throw new Error("Workflow cancellation is not started");
      return stopChannelWorkflowRuns({
        ...input,
        database: options.database,
        recoverExecutions: recoverChannelExecutions,
      });
    },
    async (input) => {
      if (!options.database) throw new Error("Workflow status is unavailable");
      return readChannelWorkflowRuns({
        ...input,
        database: options.database,
      });
    },
    () => hostSessions,
  );
  const channelReplyServer = await createChannelReplyServerAtComposition(
    options,
    channelSupervisor,
  );
  const unsubscribeProviderApplicationChanges =
    options.providerApplications?.onConfigurationChanged?.((change) =>
      restartProviderApplicationChannelConsumers(options.database, channelSupervisor, change),
    );
  if (unsubscribeProviderApplicationChanges !== undefined) {
    ownership.own(async () => {
      unsubscribeProviderApplicationChanges();
    });
  }

  const application = createHubApplication(
    hubApplicationOptions(
      options,
      registrations,
      executionAuthority,
      outputRegistry,
      channelSupervisor,
      channelReplyServer,
      accessStore,
      accessTickets,
      (access) => {
        hostSessions = access;
      },
    ),
  );
  dispatchChannelWorkflow = (input) => application.hub.dispatchChannelWorkflow(input);
  recoverChannelExecutions = async (ids) => {
    if (!application.hub.daemonModule) throw new Error("Daemon lifecycle is unavailable");
    await application.hub.daemonModule.lifecycle.recoverWorkflowDeadlineExecutions(ids);
  };
  // COMPAT(clisbot-control-plane): the channel supervisor's accounts run their
  // own transports (Slack Socket Mode, Telegram getUpdates poll) plus an
  // outbound trusted-client daemon connection each. `startAll` boots them at
  // composition; without a matching `stopAll` in the disposal chain a SIGTERM
  // leaves those loops + sockets open, so the process never exits. Registered
  // last so `CompositionResources` (reverse order) stops the channel plane —
  // the top-most consumer — before the core hub and the outer composition close.
  ownership.own(() => application.hub.stop());
  // COMPAT(clisbot-control-plane): boot recovery — install + start every enabled
  // channel account, isolated per account; the supervisor is null whenever the
  // kill-switch is off. It runs in the background: an account waits for its Host's
  // connection, and a Host connects through this runtime's daemon socket, so
  // awaiting it here held every request until the Host wait timed out.
  let channelStartup: Promise<void> = Promise.resolve();
  ownership.own(async () => {
    await channelStartup;
    await channelSupervisor?.stopAll();
  });
  await application.hub.start(registrations.flatMap((registration) => registration.sources));
  channelStartup = (channelSupervisor?.startAll() ?? Promise.resolve()).catch((error: unknown) => {
    logger.error({ err: error }, "channel plane start failed");
  });

  const resources = options.database === null ? null : new OrganizationResources(options.database);
  const accessLeaseRevocation =
    options.accessLeaseRevocation ??
    (accessTickets === null
      ? null
      : new AccessLeaseRevocation(accessTickets, (daemonId, leaseIds) => {
          application.hub.revokeAccessLeases(daemonId, leaseIds);
        }));
  const managementApi = createManagementApi(
    options,
    accessStore,
    accessTickets,
    channelSupervisor,
    accessLeaseRevocation,
    application.publicOperations,
    application.operations.handleOrganizationDaemonRevocation,
    application.operations.handleOrganizationDaemonRename,
    async (request, input) => {
      const action = connections.get(input.provider)?.actions["disconnect"];
      if (action === undefined) {
        return Response.json({ error: "provider_not_configured" }, { status: 409 });
      }
      const url = new URL(request.url);
      url.searchParams.set("organizationSlug", input.organizationSlug);
      url.searchParams.set("connectionId", input.connectionId);
      return action(new Request(url, { method: "POST", headers: request.headers }));
    },
    () => hostSessions,
  );
  return {
    hub: application.hub,
    operations: application.operations,
    publicApi: application.publicApi,
    managementApi,
    resources,
    billing: options.billing,
    providerApplications: providerApplicationsFor(options),
    projectDashboard:
      options.database === null || options.auth === null
        ? null
        : new ProjectDashboard(options.database, options.auth, githubConfiguration, (projectId) =>
            application.configurationForProject(projectId),
          ),
    triggerDashboard: triggerDashboardFor(options),
    ...entitlementSurfaces(options),
    testTriggerRoutes: options.testTriggerRoutes ?? false,
    ...(options.auth?.deviceSocket
      ? { deviceSocket: options.auth.deviceSocket.bind(options.auth) }
      : {}),
    auth: (request) => {
      if (options.database === null) {
        return Promise.resolve(Response.json({ error: "database_unavailable" }, { status: 503 }));
      }
      return options.auth === null
        ? Promise.resolve(Response.json({ error: "auth_unavailable" }, { status: 503 }))
        : options.auth.handle(request);
    },
    browserAccount: (request) => {
      if (options.database === null || options.auth?.browserAccount === undefined) {
        return Promise.resolve(Response.json({ error: "auth_unavailable" }, { status: 503 }));
      }
      return options.auth.browserAccount(request);
    },
    signInEmail(data, headers) {
      if (options.database === null || options.auth?.signInEmail === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signInEmail(data, headers);
    },
    signUpEmail(data, headers, invitationId) {
      if (options.database === null || options.auth?.signUpEmail === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signUpEmail(data, headers, invitationId);
    },
    claimInstance(operator, headers) {
      if (options.database === null || options.auth?.claimInstance === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.claimInstance(operator, headers);
    },
    completeAppOnboarding(request) {
      if (options.database === null || options.auth?.completeAppOnboarding === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.completeAppOnboarding(request);
    },
    signOut(headers) {
      if (options.database === null || options.auth?.signOut === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signOut(headers);
    },
    changePassword(data, headers) {
      if (options.database === null || options.auth?.changePassword === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.changePassword(data, headers);
    },
    organizationResources(request) {
      if (resources === null || options.auth === null) {
        return Promise.reject(new Error("organization resources are unavailable"));
      }
      return options.auth.resources(request, resources);
    },
    connectionStatus: async (request) => {
      if (options.database === null || options.auth === null) {
        return Response.json({ error: "database_unavailable" }, { status: 503 });
      }
      const url = new URL(request.url);
      const organizationSlug = url.searchParams.get("organizationSlug");
      if (organizationSlug === null) {
        return Response.json({ error: "organization_required" }, { status: 400 });
      }
      const { tenant } = await resolveRouteTenant(options.auth, options.database, request, {
        organizationSlug,
      });
      const bindings = await options.database.organizationConnectionUsage(tenant.organization.id);
      const statuses = Object.fromEntries(
        [...connections.values()].map((connection) => [
          connection.name,
          connection.status(bindings),
        ]),
      );
      return Response.json({
        canManage: tenant.membership.role !== "member",
        ...statuses,
      });
    },
    connectionAction: (request, provider, action) => {
      if (options.database === null || options.auth === null) {
        return Promise.resolve(Response.json({ error: "database_unavailable" }, { status: 503 }));
      }
      return (
        connections.get(provider)?.actions[action]?.(request) ??
        Promise.resolve(Response.json({ error: "provider_not_configured" }, { status: 409 }))
      );
    },
    webhook: (request) =>
      requests.get("webhook")?.(request) ??
      Promise.resolve(new Response("Not Found", { status: 404 })),
    billingWebhook: (request) =>
      options.billing === null
        ? Promise.resolve(new Response("Not Found", { status: 404 }))
        : options.billing.handleWebhook(request),
    billingPlans: async () => {
      // Unconfigured means self-hosted: the billing routes are not registered, so the public
      // catalog endpoint does not exist rather than serving an empty list. Null tells the route
      // to answer 404 — see the plan's "no config means billing routes are never registered".
      if (options.billing === null || options.database === null) return null;
      return options.billing.publicCatalog();
    },
    billingConfigured: () => options.billing !== null,
    billingOverview: async (request, organizationSlug): Promise<BillingOverviewView> => {
      const { billing, database } = requireBilling(options);
      const { tenant } = await resolveRouteTenant(requireAuth(options), database, request, {
        organizationSlug,
      });
      const [subscription, plans] = await Promise.all([
        billing.subscriptionSnapshot(tenant.organization.id),
        billing.publicCatalog(),
      ]);
      return {
        organization: {
          name: tenant.organization.name,
          slug: tenant.organization.slug ?? organizationSlug,
        },
        canManage: capabilitiesFor(tenant.membership.role).manageResources,
        subscription,
        plans,
      };
    },
    billingCheckout: async (request, input: BillingCheckoutInput) => {
      const { billing, database } = requireBilling(options);
      const { account, tenant } = await resolveRouteTenant(
        requireAuth(options),
        database,
        request,
        {
          organizationSlug: input.organizationSlug,
        },
      );
      if (!capabilitiesFor(tenant.membership.role).manageResources) {
        throw new BillingForbiddenError();
      }
      const billingUrl = billingReturnUrl(
        options,
        request,
        tenant.organization.slug,
        input.organizationSlug,
      );
      return billing.createCheckout({
        organizationId: tenant.organization.id,
        planSlug: input.planSlug,
        interval: input.interval,
        successUrl: billingUrl,
        cancelUrl: billingUrl,
        accountEmail: account.account.email,
        accountName: account.account.name,
      });
    },
    billingPortal: async (request, organizationSlug) => {
      const { billing, database } = requireBilling(options);
      const { tenant } = await resolveRouteTenant(requireAuth(options), database, request, {
        organizationSlug,
      });
      if (!capabilitiesFor(tenant.membership.role).manageResources) {
        throw new BillingForbiddenError();
      }
      const returnUrl = billingReturnUrl(
        options,
        request,
        tenant.organization.slug,
        organizationSlug,
      );
      const portal = await billing.createPortal({
        organizationId: tenant.organization.id,
        returnUrl,
      });
      return { url: portal?.url ?? null };
    },
    providerRequest: (name, request) =>
      requests.get(name)?.(request) ?? Promise.resolve(new Response("Not Found", { status: 404 })),
    stop: () => ownership.close(),
  };
}

function createManagedAccessServices(options: ApplicationCompositionOptions): {
  accessStore: AccessStore | null;
  accessTickets: AccessTicketService | null;
} {
  if (options.databaseRuntime === undefined) {
    return { accessStore: null, accessTickets: options.accessTickets ?? null };
  }
  const accessStore = new AccessStore(options.databaseRuntime);
  const accessTickets =
    options.accessTickets ??
    new AccessTicketService(options.databaseRuntime, accessStore, {
      ...(options.managedAccessLeaseDurationMs === undefined
        ? {}
        : { leaseDurationMs: options.managedAccessLeaseDurationMs }),
      ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
    });
  return { accessStore, accessTickets };
}

interface ProviderRuntimeCatalog {
  connections: Map<string, ProviderRegistration["connection"]>;
  integrations: Map<string, ProviderIntegrationRegistration>;
  outputRegistry: OutputExecutorRegistry;
  requests: Map<string, (incoming: Request) => Promise<Response>>;
  githubConfiguration: NonNullable<ProviderRegistration["githubConfiguration"]> | undefined;
}

function createProviderRuntimeCatalog(
  registrations: readonly ProviderRegistration[],
): ProviderRuntimeCatalog {
  const connections = new Map(
    registrations.map((registration) => [registration.connection.name, registration.connection]),
  );
  if (connections.size !== registrations.length) {
    throw new Error("provider connection registrations must have unique names");
  }
  const integrations = new Map<string, ProviderIntegrationRegistration>();
  for (const registration of registrations) {
    if (registration.integration !== undefined) {
      integrations.set(registration.connection.name, registration.integration);
    }
  }
  const outputRegistry = new OutputExecutorRegistry();
  for (const output of registrations.flatMap((registration) => registration.outputs)) {
    outputRegistry.register(output);
  }
  const requests = new Map<string, (incoming: Request) => Promise<Response>>();
  for (const request of registrations.flatMap((registration) => registration.requests)) {
    if (requests.has(request.name)) {
      throw new Error(`provider request registrations must have unique names: ${request.name}`);
    }
    requests.set(request.name, (incoming) => request.handle(incoming));
  }
  const githubConfigurations = registrations.flatMap((registration) =>
    registration.githubConfiguration === undefined ? [] : [registration.githubConfiguration],
  );
  if (githubConfigurations.length > 1) {
    throw new Error("GitHub configuration registrations must be unique");
  }
  return {
    connections,
    integrations,
    outputRegistry,
    requests,
    githubConfiguration: githubConfigurations[0],
  };
}

/**
 * Restarts every enabled account whose Connection reads the replaced
 * Provider Application credential. The Channel runtime is deliberately
 * single-organization today, so ambiguity fails closed instead of restarting
 * an account with the same name from an arbitrary organization.
 */
export async function restartProviderApplicationChannelConsumers(
  database: Database | null,
  supervisor: ChannelSupervisor | null,
  change: ProviderApplicationConfigurationChange,
  loadControlPlane: (
    database: Database,
    organizationId?: string,
  ) => Promise<ChannelControlPlaneSnapshot> = loadChannelControlPlane,
): Promise<void> {
  if (database === null || supervisor === null || change.provider !== "slack") return;
  const organizations = await database.listOrganizationsForOperator();
  if (organizations.length === 0) return;
  if (organizations.length !== 1) {
    throw new Error("Channel credential reload requires exactly one active organization");
  }
  const organization = organizations[0]!;
  const usage = await database.organizationConnectionUsage(organization.id);
  const connectionIds = new Set(
    usage.slack
      .filter(({ providerApplicationId }) => providerApplicationId === change.providerApplicationId)
      .map(({ id }) => id),
  );
  if (connectionIds.size === 0) return;
  const snapshot = await loadControlPlane(database, organization.id);
  if (!snapshot.controlPlane.enabled) return;
  for (const account of snapshot.controlPlane.accounts) {
    if (
      account.channel !== "slack" ||
      !connectionIds.has(account.connectionId) ||
      !account.enabled ||
      !account.channelEnabled
    ) {
      continue;
    }
    await supervisor.startAccount(account.channel, account.accountId);
  }
}

function createManagementApi(
  options: ApplicationCompositionOptions,
  accessStore: AccessStore | null,
  accessTickets: AccessTicketService | null,
  channelSupervisor: import("./channels/supervisor/types.js").ChannelSupervisor | null,
  accessLeaseRevocation: AccessLeaseRevocation | null,
  publicOperations: import("./public-operations/index.js").PublicOperations | null,
  revokeDaemon: NonNullable<ConstructorParameters<typeof ManagementApi>[0]["revokeDaemon"]>,
  renameDaemon: NonNullable<ConstructorParameters<typeof ManagementApi>[0]["renameDaemon"]>,
  disconnectProviderConnection: NonNullable<
    ConstructorParameters<typeof ManagementApi>[0]["disconnectProviderConnection"]
  >,
  hostSessions: () => import("./daemons/protocol.js").DaemonSessionAccess | undefined,
): ManagementApi | null {
  if (
    options.database === null ||
    options.databaseRuntime === undefined ||
    options.auth === null ||
    accessStore === null ||
    accessTickets === null ||
    accessLeaseRevocation === null
  ) {
    return null;
  }
  const notificationMailer = composeNotificationMailer();
  return new ManagementApi({
    database: options.database,
    runtime: options.databaseRuntime,
    auth: options.auth,
    access: accessStore,
    tickets: accessTickets,
    ...(options.auth.publicCredentials ? { credentials: options.auth.publicCredentials } : {}),
    channelSupervisor,
    readOnboardingBot: onboardingBotReader(hostSessions),
    providerApplications: options.providerApplications ?? null,
    disconnectProviderConnection,
    accessLeaseRevocation,
    manualRuns: publicOperations,
    revokeDaemon,
    renameDaemon,
    ...(notificationMailer === undefined ? {} : { notificationMailer }),
  });
}

// COMPAT(clisbot-control-plane): build the channel supervisor at composition
// time, only when the kill-switch is on and the runtime + data dir are
// threaded. The factory loads through a literal dynamic import: Vite bundles
// the production entry into one start-server file, where a variable
// specifier `import()` has no file to resolve at runtime and the whole plane
// degrades to "supervisor unavailable". Any construction failure still
// degrades the plane (the ops layer reports the supervisor as unavailable)
// instead of failing the instance.
async function createChannelSupervisorAtComposition(
  options: ApplicationCompositionOptions,
  access: AccessStore | null,
  accessTickets: AccessTicketService | null,
  dispatchWorkflow: import("./channels/plane/types.js").ChannelPlaneDeps["dispatchWorkflow"],
  cancelWorkflowRuns: NonNullable<
    import("./channels/plane/types.js").ChannelPlaneDeps["cancelWorkflowRuns"]
  >,
  readWorkflowRuns: NonNullable<
    import("./channels/plane/types.js").ChannelPlaneDeps["readWorkflowRuns"]
  >,
  hostSessions: () => import("./daemons/protocol.js").DaemonSessionAccess | undefined,
): Promise<import("./channels/supervisor/types.js").ChannelSupervisor | null> {
  if (!isChannelsEnabled()) return null;
  if (
    options.database === null ||
    options.databaseRuntime === undefined ||
    options.hubDataDir === undefined
  ) {
    return null;
  }
  const { database, databaseRuntime, hubDataDir } = options;
  try {
    const factory = await import("./channels/supervisor/index.js");
    // Phase-1 channel admission (docs/audits/2026-09-10): the composition root
    // owns the access/ticket wiring; the supervisor only supplies each account's
    // daemon reference + stable clientId. Absent when managed access is unwired
    // (no tickets) — the trusted (unticketed) session then admits as today.
    const buildDaemonAccessTicketResolver =
      access !== null && accessTickets !== null
        ? await createChannelDaemonAccessTicketFactory(database, access, accessTickets)
        : undefined;
    const resolveDaemonTarget = createChannelDaemonTargetFactory(database, process.env);
    return factory.createChannelSupervisor({
      hostSessions,
      ...(access && accessTickets && options.publicBaseUrl
        ? {
            resolveSessionIdentity: (target, source) =>
              resolveChannelOperationIdentity(
                { access, hubOrigin: options.publicBaseUrl! },
                target,
                source,
              ),
            buildSessionOperationTicketResolver: (target) =>
              createChannelOperationTicketResolver(
                {
                  database,
                  access,
                  tickets: accessTickets,
                  hubOrigin: options.publicBaseUrl!,
                },
                target,
              ),
          }
        : {}),
      database,
      databaseRuntime,
      dataDir: hubDataDir,
      ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
      // The packaged pins file lives at the Hub package root; in the Vite
      // bundle `import.meta.url` points into `.output/`, so pin it explicitly.
      pinsPath: runtimeFile("channel-pins.json"),
      logger: channelLogger,
      // Channel accounts run in the Hub process, while the execution daemon
      // may live in a separate sandbox pod. An explicit URL is required in
      // that deployment; otherwise discovery incorrectly targets Hub-local
      // 127.0.0.1:6868.
      ...(process.env["CLISBOT_HUB_CHANNEL_DAEMON_URL"]
        ? { daemon: { url: process.env["CLISBOT_HUB_CHANNEL_DAEMON_URL"] } }
        : {}),
      dispatchWorkflow,
      cancelWorkflowRuns,
      readWorkflowRuns,
      ...(process.env["CLISBOT_HUB_APP_WEB_URL"]
        ? { appWebUrl: process.env["CLISBOT_HUB_APP_WEB_URL"] }
        : {}),
      ...(access
        ? {
            commandAccess: access,
            authorizeChannelConfiguration: ({ principal, candidate, route }) =>
              assertChannelConfigurationDelegation({
                access,
                database,
                principal,
                bundle: candidate.bundle,
                controlPlane: candidate.controlPlane,
                routes: [route],
              }),
          }
        : {}),
      ...(access === null || options.databaseRuntime === undefined
        ? {}
        : { resolveChannelSender: createChannelSenderResolver(access, options.databaseRuntime) }),
      ...(access === null
        ? {}
        : {
            authorizeChannelApproval: ({
              organizationId,
              account,
              responderIdentity,
              target,
              privilege,
            }) =>
              target.projectId === undefined
                ? Promise.resolve(false)
                : access.allowsChannelApproval({
                    organizationId,
                    connectionId: account.connectionId,
                    channel: account.channel,
                    senderIdentity: responderIdentity,
                    daemonReference: target.daemonReference,
                    projectId: target.projectId,
                    privilege,
                  }),
            consumeChannelIdentityChallenge: async ({
              organizationId,
              account,
              senderIdentity,
              senderName,
              code,
            }) => {
              const prefix = `${account.channel}:`;
              const consumed = await access.consumeChannelIdentityChallenge({
                organizationId,
                connectionId: account.connectionId,
                externalSubjectId: senderIdentity.startsWith(prefix)
                  ? senderIdentity.slice(prefix.length)
                  : senderIdentity,
                displayName: senderName ?? null,
                code,
              });
              return consumed.status;
            },
          }),
      ...(options.claimSlackInbound === undefined
        ? {}
        : { claimSlackInbound: options.claimSlackInbound }),
      ...(buildDaemonAccessTicketResolver === undefined ? {} : { buildDaemonAccessTicketResolver }),
      resolveDaemonTarget,
    });
  } catch (error) {
    reportFailure(error, {
      operation: "channel_supervisor.compose",
      component: "channels",
    });
    return null;
  }
}

/**
 * The per-account access-ticket factory (docs/audits/2026-09-10). Resolves the
 * account's route daemon (reference → active daemon record, UUID-else-slug like
 * `resolveChannelAgentAccess`), mints under the org owner membership when that
 * daemon runs `external` mode, and returns undefined (no ticket) for `off`.
 */
async function createChannelDaemonAccessTicketFactory(
  database: Database,
  access: AccessStore,
  accessTickets: AccessTicketService,
): Promise<
  (
    target: import("./channels/daemon/access-ticket.js").ChannelAccessTicketTarget,
  ) => () => Promise<string | undefined>
> {
  const { createChannelAccessTicketResolver } = await import("./channels/daemon/access-ticket.js");
  const isUuid = (value: string): boolean =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
  const deps = {
    resolveDaemon: async ({
      organizationId,
      daemonReference,
    }: {
      organizationId: string;
      daemonReference: string;
    }) => {
      const record = isUuid(daemonReference)
        ? await database.findDaemonForOrganization(organizationId, daemonReference)
        : await database.findDaemonBySlugForOrganization(organizationId, daemonReference);
      return record === undefined || record.status !== "active"
        ? undefined
        : { id: record.id, managedAccessMode: record.managedAccessMode };
    },
    resolveOwner: (organizationId: string) => access.resolveOrganizationOwner(organizationId),
    issueTicket: (input: {
      organizationId: string;
      daemonId: string;
      userId: string;
      membershipId: string;
      clientId: string;
    }) => accessTickets.issue(input),
  };
  return (target) => createChannelAccessTicketResolver(deps, target);
}

/**
 * Resolve an account's route daemon to ordered socket candidates from that
 * daemon's persisted `ConnectionOffer` — the same offer any trusted client
 * (app/web) reaches it by, so channels are multi-daemon by construction
 * (per-daemon, determined when the daemon connects), not a single global URL.
 * `CLISBOT_HUB_CHANNEL_DAEMON_TRANSPORT` (auto|direct|relay|loopback) orders the
 * candidates. Returns `[]` when the daemon has no offer, so the supervisor falls
 * back to the global `daemon` env url or loopback discovery.
 */
function createChannelDaemonTargetFactory(
  database: Database,
  env: NodeJS.ProcessEnv,
): (target: { organizationId: string; daemonReference: string }) => Promise<{
  urls: string[];
  daemonPublicKeyB64?: string;
  daemonId?: string;
  daemonSlug?: string;
}> {
  const isUuid = (value: string): boolean =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
  const mode = (env["CLISBOT_HUB_CHANNEL_DAEMON_TRANSPORT"] ?? "auto").toLowerCase();
  return async ({ organizationId, daemonReference }) => {
    const record = isUuid(daemonReference)
      ? await database.findDaemonForOrganization(organizationId, daemonReference)
      : await database.findDaemonBySlugForOrganization(organizationId, daemonReference);
    if (record === undefined || record.status !== "active" || record.connectionOffer === null) {
      return { urls: [] };
    }
    const offer = record.connectionOffer;
    return {
      urls: channelDaemonCandidates(offer, mode),
      daemonPublicKeyB64: offer.daemonPublicKeyB64,
      daemonId: record.id,
      daemonSlug: record.slug,
    };
  };
}

/**
 * Build the ordered candidate URL list from a `ConnectionOffer` per transport
 * mode. `auto` prefers direct then relay; the relay candidate is a relay-client
 * URL the channel client tunnels with E2EE using the offer's `daemonPublicKeyB64`.
 */
function channelDaemonCandidates(offer: ConnectionOffer, mode: string): string[] {
  const direct =
    offer.direct !== undefined
      ? buildDaemonWebSocketUrl(offer.direct.endpoint, { useTls: offer.direct.useTls ?? true })
      : undefined;
  const relay = offer.relay
    ? buildRelayWebSocketUrl({
        endpoint: offer.relay.endpoint,
        useTls: offer.relay.useTls ?? true,
        serverId: offer.serverId,
        role: "client",
      })
    : undefined;
  switch (mode) {
    case "loopback":
      return [];
    case "direct":
      return direct !== undefined ? [direct] : [];
    case "relay":
      return relay ? [relay] : [];
    default: // "auto"
      return [direct, relay].filter((url): url is string => url !== undefined);
  }
}

// COMPAT(clisbot-control-plane): the tool-path channel-reply MCP endpoint
// (E4) — the hub-side `message` tool served at
// `/mcp/channel/<opaque-capability>`. Built only when the channel plane is on and the
// supervisor is present; the single provisioned organization (P0) scopes its
// delivery-ledger rows. The post path is the supervisor's `channelReplyPost`
// (the vertical's `sendText` through `postFor`). Any construction failure
// degrades the plane (the endpoint answers 503) instead of failing the
// instance.
async function createChannelReplyServerAtComposition(
  options: ApplicationCompositionOptions,
  supervisor: import("./channels/supervisor/types.js").ChannelSupervisor | null,
): Promise<ChannelReplyServer | null> {
  const capabilities = supervisor?.channelReplyCapabilities;
  if (supervisor === null || capabilities === undefined) return null;
  if (options.database === null || options.databaseRuntime === undefined) {
    return null;
  }
  try {
    const organizations = await options.database.listOrganizationsForOperator();
    if (organizations.length !== 1) return null;
    const { createChannelReplyServer } = await import("./channels/channel-reply.js");
    return createChannelReplyServer({
      organizationId: organizations[0]!.id,
      store: new ChannelStore(options.databaseRuntime),
      outputStore: options.database,
      resolveCapability: (token) => capabilities.resolve(token, organizations[0]!.id),
      admitsPathToken: (token) => capabilities.admitsPathToken(token),
      reserveTurnOutput: (token) => capabilities.reserveTurnOutput(token),
      noteDelivery: (token, delivery) => capabilities.noteDelivery(token, delivery),
      admitProgress: (token) => capabilities.admitProgress(token),
      log: channelLogger,
      post: (ref, text, postOptions) => supervisor.channelReplyPost(ref, text, postOptions),
      mediaPost: (ref, file) => supervisor.channelReplyMediaPost(ref, file),
      readLocalFile: (_capability, token, path, maxBytes) => {
        if (!supervisor.readChannelReplyFile) throw new Error("Host file transfer is unavailable");
        return supervisor.readChannelReplyFile(token, path, maxBytes);
      },
    });
  } catch (error) {
    reportFailure(error, {
      operation: "channel_reply.compose",
      component: "channels",
    });
    return null;
  }
}

/** The `HubRuntimeOptions` the composition threads to the application hub. */
function hubApplicationOptions(
  options: ApplicationCompositionOptions,
  registrations: readonly ProviderRegistration[],
  executionAuthority: ExecutionAuthority | undefined,
  outputRegistry: OutputExecutorRegistry,
  channelSupervisor: import("./channels/supervisor/types.js").ChannelSupervisor | null,
  channelReplyServer: ChannelReplyServer | null,
  accessStore: AccessStore | null,
  accessTickets: AccessTicketService | null,
  publishDaemonSessions: (access: import("./daemons/protocol.js").DaemonSessionAccess) => void,
): HubRuntimeOptions {
  return {
    publishDaemonSessions,
    database: options.database,
    ...(options.providerApplications ? { providerApplications: options.providerApplications } : {}),
    ...(options.databaseRuntime === undefined ? {} : { databaseRuntime: options.databaseRuntime }),
    ...(accessStore === null ? {} : { accessStore }),
    ...(accessTickets === null ? {} : { accessTickets }),
    entitlements: options.entitlements,
    providerFactories: registrations.flatMap((registration) => registration.triggerProviders),
    ...(executionAuthority === undefined ? {} : { executionAuthority }),
    attachmentResolvers: Object.fromEntries(
      registrations.flatMap((registration) =>
        registration.attachment === undefined
          ? []
          : [[registration.attachment.provider, registration.attachment.resolve] as const],
      ),
    ),
    ...(options.auth === null ? {} : { browserOrganizationAccess: options.auth }),
    publicApi:
      options.auth?.publicCredentials === undefined
        ? { status: "unavailable" }
        : { status: "enabled", authenticator: options.auth.publicCredentials },
    ...(options.daemonEnrollmentOrigin
      ? { daemonEnrollmentOrigin: options.daemonEnrollmentOrigin }
      : {}),
    ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
    ...(options.completionTokenSecret === undefined
      ? {}
      : { completionTokenSecret: options.completionTokenSecret }),
    outputRegistry,
    ...(options.daemonConnectionForId === undefined
      ? {}
      : { daemonConnectionForId: options.daemonConnectionForId }),
    // COMPAT(clisbot-control-plane): the channel ops mirror operator secrets
    // into the same data directory the embedded database lives in.
    ...(options.hubDataDir === undefined ? {} : { hubDataDir: options.hubDataDir }),
    channelSupervisor,
    // COMPAT(clisbot-control-plane): the tool-path channel-reply MCP endpoint.
    channelReplyServer,
  };
}

/** pino's logger satisfies the plane's `PlaneLogger` seam (every level; a
 * warn-only seam made the monitor-failure detail invisible in hub.log). */
const channelLogger: import("./channels/plane/types.js").PlaneLogger = {
  debug: (message, meta) => logger.debug(meta, message),
  info: (message, meta) => logger.info(meta, message),
  warn: (message, meta) => logger.warn(meta, message),
  error: (message, meta) => logger.error(meta, message),
};

function triggerDashboardFor(options: ApplicationCompositionOptions): TriggerDashboard | null {
  return options.database === null || options.auth === null
    ? null
    : new TriggerDashboard(options.database, options.auth);
}

function providerApplicationsFor(
  options: ApplicationCompositionOptions,
): ProviderApplications | null {
  return options.providerApplications ?? null;
}

function createConnectionsForOrganization(
  database: Database | null,
  integrations: ReadonlyMap<string, ProviderIntegrationRegistration>,
): (organizationId: string) => ConnectionResolver {
  return (organizationId) => async (connectionSlug, value, context) => {
    if (database === null) throw new Error("connection inventory unavailable");
    const usage = await database.organizationConnectionUsage(organizationId);
    const candidates = [
      ...usage.github.map((connection) => ({
        provider: "github" as const,
        connection,
      })),
      ...usage.discord.map((connection) => ({
        provider: "discord" as const,
        connection,
      })),
      ...usage.slack.map((connection) => ({
        provider: "slack" as const,
        connection,
      })),
    ].filter(
      ({ connection }) =>
        connection.organizationId === organizationId && connection.slug === connectionSlug,
    );
    if (candidates.length === 0) {
      throw new Error(`connection slug is unavailable: ${connectionSlug}`);
    }
    if (candidates.length !== 1) {
      throw new Error(`connection slug is ambiguous: ${connectionSlug}`);
    }
    const integration = integrations.get(candidates[0]!.provider);
    if (integration === undefined) {
      throw new Error(`connection capability is unavailable: ${connectionSlug}`);
    }
    return integration.resolve(organizationId, connectionSlug, value, context);
  };
}

function createRuntimeExecutionAuthority(
  database: Database | null,
  connectionsForOrganization: (organizationId: string) => ConnectionResolver,
  integrations: ReadonlyMap<string, ProviderIntegrationRegistration>,
): ExecutionAuthority | undefined {
  if (database === null) return undefined;
  const githubAuthority = [...integrations.values()].find(
    (integration) => integration.githubAuthority !== undefined,
  )?.githubAuthority;
  return createExecutionAuthority({
    connectionsForOrganization,
    ...(githubAuthority === undefined ? {} : { githubAuthority }),
    isExecutionActive: async (executionId) => {
      const execution = await database.findAgentExecutionById(executionId);
      return execution?.status === "spawning" || execution?.status === "running";
    },
  });
}

/**
 * Billing operations are only reachable through the dashboard billing route, which the
 * `billingConfigured()` guard keeps off self-hosted instances. A null here is therefore a
 * routing bug, not a user-facing state — hence a thrown error rather than a returned outcome.
 */
function requireBilling(options: ApplicationCompositionOptions): {
  billing: BillingRuntime;
  database: Database;
} {
  if (options.billing === null || options.database === null) {
    throw new Error("billing is not configured");
  }
  return { billing: options.billing, database: options.database };
}

function requireAuth(options: ApplicationCompositionOptions): AuthServer {
  if (options.auth === null) throw new Error("browser auth is not configured");
  return options.auth;
}

/**
 * The two org/instance entitlement surfaces, present together whenever a database, browser auth,
 * and the core entitlements service all exist. Neither depends on billing — Usage renders on
 * self-hosted and hosted alike, and the operator console is gated by its own server-side flag,
 * not by Stripe.
 */
function entitlementSurfaces(options: ApplicationCompositionOptions): {
  usageDashboard: UsageDashboard | null;
  operatorConsole: OperatorConsole | null;
} {
  const { database, auth, entitlements } = options;
  if (database === null || auth === null || entitlements === null) {
    return { usageDashboard: null, operatorConsole: null };
  }
  return {
    usageDashboard: new UsageDashboard(database, auth, entitlements),
    operatorConsole: new OperatorConsole(database, auth, entitlements),
  };
}

/** The dashboard billing page — where Stripe returns the user after checkout or the portal. */
function billingReturnUrl(
  options: ApplicationCompositionOptions,
  request: Request,
  organizationSlug: string | undefined,
  fallbackSlug: string,
): string {
  const base = options.publicBaseUrl ?? new URL(request.url).origin;
  return new URL(`/o/${organizationSlug ?? fallbackSlug}/settings/billing`, base).toString();
}
