import { useQueryClient } from "@tanstack/react-query";
import * as Linking from "expo-linking";
import { useRouter } from "expo-router";
import { ZodError } from "zod";
import {
  createContext,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFetchQuery } from "@/data/query";
import { i18n } from "@/i18n/i18next";
import { getColdStartConnectTimeline } from "@/runtime/cold-start-connect";
import { HubApiClient } from "./api-client";
import type { HubConfiguration } from "./config";
import { type HubAccountScopeConfiguration, useHubAccountScopes } from "./account-scopes";
import {
  HubAccountStateSchema,
  HubRegistrationLinkSchema,
  type HubAccountState,
  type HubRegistrationLink,
  type HubSignedInState,
} from "./contracts";
import { createHubTransport } from "./transport/create";
import type { HubTransport } from "./transport/contract";
import { updateHubProfile } from "@/device-access/hub-profiles";
import { getHubDaemonListCache } from "./hub-daemon-list-cache";
import { clearHubOfflineData } from "@/clisbot/offline-storage/hub";
import { useReaderMemory } from "./reader-memory";
import { hubResourceQueryKey } from "./query-keys";
import { HubSignInReplacedError } from "./transport/auth-session";
import { HubAccountRequestError, needsOwnerSetupRecovery } from "@/device-access/hub-account-error";
import { PairedHubTransport } from "@/device-access/hub-transport";
import {
  readHubDeviceCapabilities,
  type HubDeviceCapabilities,
} from "@/device-access/hub-capabilities";

export interface HubAccountContextValue {
  googleSignInLabel?: string;
  connection?: HubDeviceCapabilities | null;
  enabled: boolean;
  /** Stable scope for existing caches and managed relationships; may be hub://<id>. */
  origin: string | null;
  /** HTTP connection route for enrollment links; null for a relay-only Hub. */
  connectionOrigin?: string | null;
  signInKind: "password" | "system-browser" | null;
  state: HubAccountState | null;
  signedIn: HubSignedInState | null;
  loading: boolean;
  error: string | null;
  signIn(input?: { email: string; password: string }): Promise<void>;
  signUp(input: {
    name: string;
    email: string;
    password: string;
    invitationId?: string;
  }): Promise<void>;
  /** Emails a sign-up link to an allowlisted company address (email-first self-registration). */
  startRegistration(email: string): Promise<HubRegistrationStart>;
  /** The registration link this page was opened with, held after it is removed from the URL. */
  registrationToken: string | null;
  inspectRegistration(token: string): Promise<HubRegistrationLink>;
  /** Creates, admits, and signs in the account; the account state refreshes on success. */
  completeRegistration(input: {
    token: string;
    name: string;
    password: string;
  }): Promise<HubRegistrationLink>;
  dismissRegistration(): void;
  /** Better Auth `update-user`; Hub validates the name and the image URL's host. */
  updateProfile(input: { name?: string; image?: string | null }): Promise<void>;
  /** Better Auth `organization/update`; Hub allows only owners to change the display name. */
  renameOrganization(name: string): Promise<void>;
  /** Undefined when this client reaches Google through the Hub sign-in page instead. */
  signInWithGoogle:
    | ((options?: { claimInstance?: boolean; returnPath?: string }) => Promise<void>)
    | undefined;
  claimInstance(input: { email: string; password: string }): Promise<void>;
  completeAppSetup(): Promise<void>;
  changePassword(input: { currentPassword: string; newPassword: string }): Promise<void>;
  acceptInvitation(invitationId: string): Promise<void>;
  signOut(): Promise<void>;
  selectOrganization(organizationId: string): Promise<void>;
  createOrganization(name: string): Promise<void>;
  inviteMember(input: {
    email: string;
    role: "admin" | "member";
    teamId?: string;
    teamIds?: string[];
  }): Promise<void>;
  cancelInvitation(invitationId: string): Promise<void>;
  changeMemberRole(input: { memberId: string; role: "owner" | "admin" | "member" }): Promise<void>;
  removeMember(memberId: string): Promise<void>;
  refresh(): Promise<void>;
  /**
   * The signed-in organization's API. `organizationId` names the organization a remembered daemon
   * list was read for; it is accepted before the account read answers (a cold start) and must
   * match the signed-in organization after.
   */
  api(organizationId?: string): HubApiClient;
}

/** Every account action of a build without Hub support. */
function notIncluded(): Promise<never> {
  return Promise.reject(new Error(i18n.t("hub.account.errors.notIncluded")));
}

const disabledValue: HubAccountContextValue = {
  enabled: false,
  origin: null,
  signInKind: null,
  state: null,
  signedIn: null,
  loading: false,
  error: null,
  signIn: notIncluded,
  signUp: notIncluded,
  startRegistration: notIncluded,
  registrationToken: null,
  inspectRegistration: notIncluded,
  completeRegistration: notIncluded,
  dismissRegistration: () => undefined,
  updateProfile: notIncluded,
  renameOrganization: notIncluded,
  signInWithGoogle: undefined,
  claimInstance: notIncluded,
  completeAppSetup: notIncluded,
  changePassword: notIncluded,
  acceptInvitation: notIncluded,
  signOut: () => Promise.resolve(),
  selectOrganization: notIncluded,
  createOrganization: notIncluded,
  inviteMember: notIncluded,
  cancelInvitation: notIncluded,
  changeMemberRole: notIncluded,
  removeMember: notIncluded,
  refresh: () => Promise.resolve(),
  api: () => {
    throw new Error(i18n.t("hub.account.errors.notIncluded"));
  },
};

const HubAccountContext = createContext<HubAccountContextValue>(disabledValue);
/** Every saved Hub's account, signed in or not; the selected one is also `useHubAccount()`. */
const HubAccountsContext = createContext<readonly HubAccountContextValue[]>([]);

/**
 * Runs one account controller per saved Hub, keyed by its logical origin, so a Host managed by
 * any of them keeps its access tickets and stays listed. Selecting a Hub only changes which
 * account the Hub screens read; it never remounts a controller, so no two controllers share a
 * Hub's credentials.
 */
export function HubAccountProvider({ children }: { children: ReactNode }) {
  const { scopes, activeOrigin } = useHubAccountScopes();
  const [published, setPublished] = useState<ReadonlyMap<string, HubAccountContextValue>>(
    () => new Map(),
  );
  const publish = useCallback((origin: string, value: HubAccountContextValue | null) => {
    setPublished((current) => {
      if (value === null ? !current.has(origin) : current.get(origin) === value) return current;
      const next = new Map(current);
      if (value === null) next.delete(origin);
      else next.set(origin, value);
      return next;
    });
  }, []);
  const accounts = useMemo(
    () => scopes.map((scope) => published.get(scope.origin) ?? loadingValue(scope)),
    [published, scopes],
  );
  const value = accounts.find((account) => account.origin === activeOrigin) ?? disabledValue;
  return (
    <>
      {scopes.map((scope) => (
        <HubAccountController
          key={scope.origin}
          configuration={scope.configuration}
          foreground={scope.origin === activeOrigin}
          publish={publish}
        />
      ))}
      <HubAccountsContext.Provider value={accounts}>
        <HubAccountContext.Provider value={value}>{children}</HubAccountContext.Provider>
      </HubAccountsContext.Provider>
    </>
  );
}

/** The account a scope shows until its controller publishes its first value. */
function loadingValue(scope: HubAccountScopeConfiguration): HubAccountContextValue {
  return {
    ...disabledValue,
    enabled: true,
    loading: true,
    origin: scope.origin,
    connectionOrigin: scope.configuration.deviceProfile
      ? (scope.configuration.deviceProfile.origin ?? null)
      : scope.configuration.origin,
  };
}

/** Makes one saved Hub's account the `useHubAccount()` value for `children`. */
export function HubAccountScope({
  account,
  children,
}: {
  account: HubAccountContextValue;
  children: ReactNode;
}) {
  return <HubAccountContext.Provider value={account}>{children}</HubAccountContext.Provider>;
}

const HubAccountController = memo(EnabledHubAccountController);

function EnabledHubAccountController({
  configuration,
  foreground,
  publish,
}: {
  configuration: HubConfiguration;
  /** Only the selected Hub acts on invitation, registration, and sign-in links in the URL. */
  foreground: boolean;
  publish(origin: string, value: HubAccountContextValue | null): void;
}) {
  const transport = useMemo<HubTransport>(() => {
    if (configuration.deviceProfile) return new PairedHubTransport(configuration.deviceProfile);
    return createHubTransport(configuration);
  }, [configuration]);
  useEffect(
    () => () => {
      if (transport instanceof PairedHubTransport) transport.close();
    },
    [transport],
  );
  const router = useRouter();
  const queryClient = useQueryClient();
  const linkedUrl = Linking.useURL();
  const currentUrl = foreground ? linkedUrl : null;
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const [consumedInvitation, setConsumedInvitation] = useState<{
    url: string | null;
    id: string;
  } | null>(null);
  const invitationId = useMemo(() => {
    const id = invitationIdFromUrl(currentUrl);
    return consumedInvitation?.url === currentUrl && consumedInvitation.id === id ? null : id;
  }, [consumedInvitation, currentUrl]);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const accountQueryKey = useMemo(
    () => ["clisbot", "hub", configuration.origin, "account", invitationId] as const,
    [configuration.origin, invitationId],
  );
  const account = useFetchQuery({
    queryKey: accountQueryKey,
    queryFn: () => readAccountState(transport, invitationId),
    dataShape: "value",
    retry: shouldRetryHubAccountQuery,
    retryDelay: hubAccountRetryDelay,
    staleTimeMs: 15_000,
  });
  const connection = useFetchQuery({
    queryKey: ["clisbot", "hub", configuration.origin, "device-capabilities"],
    queryFn: () => readHubDeviceCapabilities(transport),
    enabled: Boolean(configuration.deviceProfile),
    dataShape: "value",
    retry: shouldRetryHubAccountQuery,
    retryDelay: hubAccountRetryDelay,
    staleTimeMs: 15_000,
  });
  /** Reads the account again; true when the Hub answered, so the state is current. */
  const refetchAccount = useCallback(async () => {
    const [result] = await Promise.all([
      account.refetch(),
      ...(configuration.deviceProfile ? [connection.refetch()] : []),
    ]);
    return !result.isError;
  }, [account, configuration.deviceProfile, connection]);
  const refresh = useCallback(async () => {
    await refetchAccount();
  }, [refetchAccount]);
  /**
   * Ends the sign-out marked for this Hub, if `current` (the Hub answered) and no sign-out
   * happened since `generation` was read: an answer to something that began before a sign-out is
   * not evidence of a sign-in after it.
   */
  const acknowledgeSignIn = useCallback(
    (generation: number, current: boolean) => {
      const memory = useReaderMemory.getState();
      if (current && (memory.signOutGeneration[configuration.origin] ?? 0) === generation)
        memory.acknowledgeSignIn(configuration.origin);
    },
    [configuration.origin],
  );
  const signOutGeneration = useCallback(
    () => useReaderMemory.getState().signOutGeneration[configuration.origin] ?? 0,
    [configuration.origin],
  );
  // Signing in again as the same account keeps the daemon-list query key, so a list the Hub
  // refused (401) would stay refused until its backed-off poll. Read it again at once; a read
  // still in flight carries the old credential and is replaced.
  const readDaemonListAgain = useCallback(() => {
    const state = queryClient.getQueryData<HubAccountState>(accountQueryKey);
    if (state?.status !== "active" && state?.status !== "appSetupRequired") return;
    void queryClient.invalidateQueries({
      queryKey: hubResourceQueryKey(
        {
          origin: configuration.origin,
          organizationId: state.organization.id,
          accountId: state.account.id,
        },
        "daemons",
      ),
      exact: true,
    });
  }, [accountQueryKey, configuration.origin, queryClient]);
  useEffect(
    () =>
      transport.subscribeSessionChange?.(() => {
        // A session change made elsewhere (a sign-in in another tab): a current answer ends any
        // sign-out marked here (reader-memory.ts).
        void (async () => {
          const generation = signOutGeneration();
          acknowledgeSignIn(generation, await refetchAccount());
          readDaemonListAgain();
        })();
      }),
    [transport, refetchAccount, readDaemonListAgain, acknowledgeSignIn, signOutGeneration],
  );
  const run = useCallback(
    async (operation: () => Promise<void>, options?: { signsOut?: true }) => {
      setMutationError(null);
      const generation = signOutGeneration();
      try {
        await operation();
        const current = await refetchAccount();
        // A completed action followed by a current answer means the Hub accepted this session:
        // what the account query says now is the reader, whatever an earlier sign-out left
        // marked (reader-memory.ts).
        if (!options?.signsOut) acknowledgeSignIn(generation, current);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : i18n.t("hub.account.errors.requestFailed");
        // A newer browser sign-in replaced this one and reports its own outcome.
        if (!(error instanceof HubSignInReplacedError)) setMutationError(message);
        throw error;
      }
    },
    [refetchAccount, acknowledgeSignIn, signOutGeneration],
  );
  const signIn = useCallback(
    (input?: { email: string; password: string }) =>
      run(() => transport.signIn(input, invitationId === null ? undefined : { invitationId })).then(
        readDaemonListAgain,
      ),
    [invitationId, readDaemonListAgain, run, transport],
  );
  const signUp = useCallback(
    (input: { name: string; email: string; password: string; invitationId?: string }) =>
      run(() =>
        accountCommand(transport, "/api/auth/sign-up/email", {
          name: input.name,
          email: input.email,
          password: input.password,
          ...(input.invitationId === undefined ? {} : { invitation: input.invitationId }),
        }),
      ),
    [run, transport],
  );
  const startRegistration = useCallback(
    (email: string) => startRegistrationRequest(transport, email),
    [transport],
  );
  const { registrationToken, dismissRegistration } = useRegistrationLink(currentUrl);
  const inspectRegistration = useCallback(
    (token: string) => registrationLinkRequest(transport, "inspect", { token }),
    [transport],
  );
  const completeRegistration = useCallback(
    async (input: { token: string; name: string; password: string }) => {
      const generation = signOutGeneration();
      const link = await registrationLinkRequest(transport, "complete", input);
      if (link.status === "registered") {
        dismissRegistration();
        const current = await account.refetch();
        acknowledgeSignIn(generation, !current.isError);
      }
      return link;
    },
    [account, acknowledgeSignIn, signOutGeneration, dismissRegistration, transport],
  );
  const recoverOwnerSetup = useCallback(
    async (error: unknown) => {
      if (!needsOwnerSetupRecovery(error)) return;
      if (transport instanceof PairedHubTransport) {
        const identity = await transport.identity();
        const metadata = await identity.json();
        if (identity.ok && metadata.hubId === configuration.deviceProfile?.hubId) {
          await updateHubProfile(metadata.hubId, {
            entry: metadata.entry,
            setupStatus: metadata.setupStatus,
          });
        }
      }
      await refresh();
    },
    [transport, configuration.deviceProfile, refresh],
  );
  const signInWithGoogle = useMemo(() => {
    const start = transport.signInWithGoogle?.bind(transport);
    if (start === undefined) return undefined;
    return (options?: { claimInstance?: boolean; returnPath?: string }) =>
      run(async () => {
        try {
          await start({
            ...(invitationId === null ? {} : { invitationId }),
            ...(options?.claimInstance === true ? { claimInstance: true } : {}),
            ...(options?.returnPath === undefined ? {} : { returnPath: options.returnPath }),
          });
        } catch (error) {
          if (options?.claimInstance) await recoverOwnerSetup(error);
          throw error;
        }
      }).then(readDaemonListAgain);
  }, [invitationId, readDaemonListAgain, run, transport, recoverOwnerSetup]);
  const claimInstance = useCallback(
    (input: { email: string; password: string }) =>
      run(async () => {
        try {
          const response = await accountCommand<{
            state: "claimed" | "unavailable";
          }>(transport, "/api/auth/clisbot/claim-instance", input);
          if (response.state === "unavailable")
            throw new HubAccountRequestError("setup_unavailable", 409);
        } catch (error) {
          await recoverOwnerSetup(error);
          throw error;
        }
      }),
    [run, transport, recoverOwnerSetup],
  );

  const changePassword = useCallback(
    (input: { currentPassword: string; newPassword: string }) =>
      run(() => accountCommand(transport, "/api/auth/change-password", input)),
    [run, transport],
  );
  const completeAppSetup = useCallback(
    () => run(() => accountCommand(transport, "/api/auth/clisbot/complete-app-setup", {})),
    [run, transport],
  );
  const acceptInvitation = useCallback(
    (pendingInvitationId: string) =>
      run(async () => {
        await accountCommand(transport, "/api/auth/clisbot/accept-invitation", {
          invitationId: pendingInvitationId,
        });
        if (currentUrlRef.current !== currentUrl) return;
        // The no-invitation cache may describe the previous organization. Let the
        // new query load authoritative post-acceptance state before OAuth resumes.
        queryClient.removeQueries({
          queryKey: ["clisbot", "hub", configuration.origin, "account", null],
          exact: true,
        });
        setConsumedInvitation({ url: currentUrl, id: pendingInvitationId });
        // Preserve the current route and OAuth/PKCE parameters; only the successful
        // invitation is consumed. Failed acceptance keeps its recovery context.
        router.setParams({ invitation: undefined });
      }),
    [configuration.origin, currentUrl, queryClient, router, run, transport],
  );
  const signOut = useCallback(
    () =>
      run(
        async () => {
          const state = queryClient.getQueryData<HubAccountState>(accountQueryKey);
          const signedInId =
            state?.status === "active" || state?.status === "appSetupRequired"
              ? state.account.id
              : null;
          try {
            await transport.signOut();
          } catch (error) {
            await refresh();
            throw error;
          }
          // Read from the remembered list, so it starts before that list is forgotten.
          const clearing = clearHubOfflineData(configuration.origin);
          // Signing out hides this Hub's Hosts even while the Hub cannot confirm it.
          getHubDaemonListCache().forget(configuration.origin);
          // Only an explicit sign-out forgets who the reader was on this Hub. It holds against
          // an account answer that is still stale, until a sign-in completes.
          useReaderMemory.getState().forget(configuration.origin, signedInId);
          await clearing;
        },
        { signsOut: true },
      ),
    [run, transport, refresh, configuration.origin, queryClient, accountQueryKey],
  );
  const updateProfile = useCallback(
    (input: { name?: string; image?: string | null }) =>
      run(() => updateProfileRequest(transport, input)),
    [run, transport],
  );
  const accountState = account.data;
  const activeOrganizationId =
    accountState?.status === "active" || accountState?.status === "appSetupRequired"
      ? accountState.organization.id
      : null;
  const renameOrganization = useCallback(
    (name: string) =>
      run(() =>
        hubUpdateRequest(transport, "/api/auth/organization/update", {
          data: { name },
          ...(activeOrganizationId === null ? {} : { organizationId: activeOrganizationId }),
        }),
      ),
    [activeOrganizationId, run, transport],
  );
  const selectOrganization = useCallback(
    (organizationId: string) =>
      run(() =>
        accountCommand(transport, "/api/auth/clisbot/select-organization", {
          organizationId,
        }),
      ),
    [run, transport],
  );
  const createOrganization = useCallback(
    (name: string) =>
      run(() =>
        accountCommand(transport, "/api/auth/clisbot/create-organization", {
          name,
        }),
      ),
    [run, transport],
  );
  const inviteMember = useCallback(
    (input: { email: string; role: "admin" | "member"; teamId?: string; teamIds?: string[] }) =>
      run(() => accountCommand(transport, "/api/auth/clisbot/create-invitation", input)),
    [run, transport],
  );
  const cancelInvitation = useCallback(
    (pendingInvitationId: string) =>
      run(() =>
        accountCommand(transport, "/api/auth/clisbot/cancel-invitation", {
          invitationId: pendingInvitationId,
        }),
      ),
    [run, transport],
  );
  const changeMemberRole = useCallback(
    (input: { memberId: string; role: "owner" | "admin" | "member" }) =>
      run(() => accountCommand(transport, "/api/auth/clisbot/change-member-role", input)),
    [run, transport],
  );
  const removeMember = useCallback(
    (memberId: string) =>
      run(() =>
        accountCommand(transport, "/api/auth/clisbot/remove-member", {
          memberId,
        }),
      ),
    [run, transport],
  );
  const state = account.data ?? null;
  const signedIn =
    state?.status === "active" || state?.status === "appSetupRequired" ? state : null;
  const api = useCallback(
    (organizationId?: string) => {
      if (signedIn !== null) {
        const signedInOrganizationId = signedIn.organization.id;
        const sameOrganization =
          organizationId === undefined || organizationId === signedInOrganizationId;
        if (sameOrganization) return new HubApiClient(transport, signedInOrganizationId);
      } else if (state === null && organizationId !== undefined) {
        return new HubApiClient(transport, organizationId);
      }
      throw new Error(i18n.t("hub.account.errors.signInFirst"));
    },
    [signedIn, state, transport],
  );
  const accountError = accountErrorMessage(account.error, account.isError);
  const value = useMemo<HubAccountContextValue>(
    () => ({
      enabled: true,
      origin: configuration.origin,
      connectionOrigin: configuration.deviceProfile
        ? (configuration.deviceProfile.origin ?? null)
        : configuration.origin,
      signInKind: transport.signInKind,
      googleSignInLabel:
        transport instanceof PairedHubTransport ? transport.googleSignInLabel : undefined,
      state,
      signedIn,
      connection: configuration.deviceProfile ? (connection.data ?? null) : null,
      loading: account.isPending || Boolean(configuration.deviceProfile && connection.isPending),
      error: mutationError ?? accountError ?? signInRedirectError(currentUrl),
      signIn,
      signUp,
      startRegistration,
      registrationToken,
      inspectRegistration,
      completeRegistration,
      dismissRegistration,
      updateProfile,
      renameOrganization,
      signInWithGoogle,
      claimInstance,
      completeAppSetup,
      changePassword,
      acceptInvitation,
      signOut,
      selectOrganization,
      createOrganization,
      inviteMember,
      cancelInvitation,
      changeMemberRole,
      removeMember,
      refresh,
      api,
    }),
    [
      accountError,
      account.isPending,
      connection.data,
      connection.isPending,
      configuration.deviceProfile,
      api,
      acceptInvitation,
      configuration.origin,
      currentUrl,
      cancelInvitation,
      changePassword,
      changeMemberRole,
      claimInstance,
      completeAppSetup,
      createOrganization,
      inviteMember,
      mutationError,
      refresh,
      removeMember,
      selectOrganization,
      signIn,
      signInWithGoogle,
      signUp,
      startRegistration,
      registrationToken,
      inspectRegistration,
      completeRegistration,
      dismissRegistration,
      updateProfile,
      renameOrganization,
      signOut,
      signedIn,
      state,
      transport,
    ],
  );
  useLayoutEffect(() => {
    publish(configuration.origin, value);
  }, [configuration.origin, publish, value]);
  useLayoutEffect(() => () => publish(configuration.origin, null), [configuration.origin, publish]);
  return null;
}

const MAX_ACCOUNT_QUERY_RETRIES = 2;
const ACCOUNT_QUERY_RETRY_BASE_DELAY_MS = 250;

/**
 * Bounded retry for transient Hub account and capability failures (network hiccups, 408, 429,
 * 5xx). Definitive 4xx/auth answers and schema validation failures settle immediately.
 */
export function shouldRetryHubAccountQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_ACCOUNT_QUERY_RETRIES) return false;
  if (error instanceof ZodError) return false;
  const status = errorStatus(error);
  if (status !== null) return status === 408 || status === 429 || status >= 500;
  return true;
}

export function hubAccountRetryDelay(attemptIndex: number): number {
  return ACCOUNT_QUERY_RETRY_BASE_DELAY_MS * 2 ** attemptIndex;
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status: unknown = Reflect.get(error, "status");
  return typeof status === "number" ? status : null;
}

function accountErrorMessage(error: unknown, isError: boolean): string | null {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return isError ? i18n.t("hub.account.errors.unavailable") : null;
}

export function useHubAccount(): HubAccountContextValue {
  return useContext(HubAccountContext);
}

/** Every saved Hub's account; Host synchronization and the Host list read all of them. */
export function useHubAccounts(): readonly HubAccountContextValue[] {
  return useContext(HubAccountsContext);
}

/**
 * A request without a usable token reads as "signed out". The query stays pending while the
 * transport reads the stored sign-in once more, so a credential read that missed on a cold start
 * never shows "sign in" (connection-resilience.md).
 */
async function readAccountState(
  transport: HubTransport,
  invitationId: string | null,
): Promise<HubAccountState> {
  const state = await requestAccountState(transport, invitationId);
  getColdStartConnectTimeline().mark("hubAccount");
  if (state.status !== "signedOut" || !transport.recoverSignIn) return state;
  if (!(await transport.recoverSignIn())) return state;
  return requestAccountState(transport, invitationId);
}

async function requestAccountState(
  transport: HubTransport,
  invitationId: string | null,
): Promise<HubAccountState> {
  const path =
    invitationId === null
      ? "/api/auth/clisbot/state"
      : `/api/auth/clisbot/state?invitation=${encodeURIComponent(invitationId)}`;
  const response = await transport.request(path);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new HubAccountRequestError(
      typeof body?.error === "string" ? body.error : "request_failed",
      response.status,
    );
  }
  return HubAccountStateSchema.parse(await response.json());
}

async function accountCommand<Result = void>(
  transport: HubTransport,
  path: string,
  body: unknown,
): Promise<Result> {
  const response = await transport.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new HubAccountRequestError(
      typeof failure?.error === "string" ? failure.error : "request_failed",
      response.status,
    );
  }
  return (await response.json().catch(() => undefined)) as Result;
}

/**
 * Holds a registration link token once the page opens with `?emailRegistration=`, then removes
 * it from the URL so the single-use token stays out of history, bookmarks, and referrers.
 */
function useRegistrationLink(currentUrl: string | null) {
  const router = useRouter();
  const [registrationToken, setRegistrationToken] = useState<string | null>(null);
  const linkToken = queryParameter(currentUrl, "emailRegistration");
  useEffect(() => {
    if (linkToken === null) return;
    setRegistrationToken(linkToken);
    router.setParams({ emailRegistration: undefined });
  }, [linkToken, router]);
  const dismissRegistration = useCallback(() => setRegistrationToken(null), []);
  return { registrationToken, dismissRegistration };
}

async function registrationLinkRequest(
  transport: HubTransport,
  operation: "inspect" | "complete",
  body: object,
): Promise<HubRegistrationLink> {
  const response = await transport.request(`/api/auth/clisbot/registration/${operation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed = HubRegistrationLinkSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error(i18n.t("hub.account.errors.registrationFailed", { status: response.status }));
  }
  return parsed.data;
}

function queryParameter(value: string | null, name: string): string | null {
  if (value === null) return null;
  try {
    return new URL(value).searchParams.get(name)?.trim() || null;
  } catch {
    return null;
  }
}

/** The readable message for a Better Auth update refusal code. */
function updateErrorMessage(code: string): string | undefined {
  const messages: Record<string, string> = {
    invalid_profile_name: i18n.t("hub.account.errors.invalidProfileName"),
    invalid_profile_image: i18n.t("hub.account.errors.invalidProfileImage"),
    invalid_organization_name: i18n.t("hub.account.errors.invalidOrganizationName"),
    organization_owner_required: i18n.t("hub.account.errors.organizationOwnerRequired"),
  };
  return messages[code];
}

function updateProfileRequest(
  transport: HubTransport,
  input: { name?: string; image?: string | null },
): Promise<void> {
  return hubUpdateRequest(transport, "/api/auth/update-user", input);
}

/** A Better Auth update call whose refusal code becomes a readable message. */
async function hubUpdateRequest(
  transport: HubTransport,
  path: string,
  body: object,
): Promise<void> {
  const response = await transport.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.ok) return;
  const code: unknown = Reflect.get(Object(await response.json().catch(() => ({}))), "code");
  throw new Error(
    (typeof code === "string" ? updateErrorMessage(code) : undefined) ??
      i18n.t("hub.account.errors.saveFailed", { status: response.status }),
  );
}

/** How a registration-link request ended; `sent` also covers an address that already has an
 * account, which the Hub deliberately does not distinguish. */
export type HubRegistrationStart = "sent" | "domainNotAllowed" | "rateLimited" | "unavailable";

async function startRegistrationRequest(
  transport: HubTransport,
  email: string,
): Promise<HubRegistrationStart> {
  const response = await transport.request("/api/auth/clisbot/registration/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (response.status === 202) return "sent";
  if (response.status === 403) return "domainNotAllowed";
  if (response.status === 429) return "rateLimited";
  return "unavailable";
}

/** The message for the `?error=` code a refused Google sign-in returns with. */
function googleSignInErrorMessage(code: string): string | undefined {
  const messages: Record<string, string> = {
    registration_closed: i18n.t("hub.account.googleSignIn.registrationClosed"),
    google_email_unverified: i18n.t("hub.account.googleSignIn.emailUnverified"),
    account_already_linked_to_different_user: i18n.t(
      "hub.account.googleSignIn.linkedToDifferentAccount",
    ),
    google_profile_unavailable: i18n.t("hub.account.googleSignIn.profileUnavailable"),
    instance_unavailable: i18n.t("hub.account.googleSignIn.instanceUnavailable"),
    unable_to_link_account: i18n.t("hub.account.googleSignIn.unableToLink"),
    account_not_linked: i18n.t("hub.account.googleSignIn.accountNotLinked"),
  };
  return messages[code];
}

function signInRedirectError(value: string | null): string | null {
  if (value === null) return null;
  try {
    const code = new URL(value).searchParams.get("error");
    return code === null ? null : (googleSignInErrorMessage(code) ?? null);
  } catch {
    return null;
  }
}

function invitationIdFromUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const invitationId = new URL(value).searchParams.get("invitation")?.trim();
    return invitationId ? invitationId : null;
  } catch {
    return null;
  }
}
