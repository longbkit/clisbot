import { oauthProductSession } from "./oauth-product-session.js";
import {
  MasterPasswordReset,
  MASTER_PASSWORD_RESET_PATH,
  recoverySessionValid,
} from "./master-password-reset.js";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { oauthProvider } from "@better-auth/oauth-provider";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { APIError } from "better-call";
import { z } from "zod";
import * as schema from "../db/schema.js";
import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { OrganizationApiKeys } from "./api-keys.js";
import { OrganizationCliCredentials } from "./cli-credentials.js";
import { PublicCredentialAuthenticator } from "./public-credentials.js";
import { CREDENTIAL_IDENTITY_PATH, CredentialIdentity } from "./credential-identity.js";
import {
  InstanceSetup,
  type InitialOperator,
  type InstanceClaim,
} from "../instance-setup/index.js";
import {
  defaultInstanceAuthPolicy,
  PASSWORD_MIN_LENGTH,
  type InstanceAuthPolicy,
} from "./instance-policy.js";
import { RegistrationAdmissionError } from "./registration-admission.js";
import type { GoogleAuthConfig, GoogleIdTokenConfig } from "./google-sign-in.js";
import { composeRegistration } from "./registration-routes.js";
import { DEFAULT_PROFILE_IMAGE_HOSTS, UPDATE_USER_PATH } from "./profile-update.js";
import { UPDATE_ORGANIZATION_PATH } from "./organization-profile.js";
import { runInRegistrationScope } from "./registration-scope.js";
import type {
  OrganizationResourceReader,
  OrganizationResources,
} from "../organizations/resources.js";
import {
  OrganizationAccess,
  type AccountAccessValue,
  type AccountSession,
  type OrganizationAccessValue,
} from "./organization-access.js";
import { clisbotOrganizationPlugin } from "./organization-policy.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  UNLIMITED_PROVISIONING,
  type ProvisioningEntitlementResolver,
} from "../organizations/provisioning.js";
import { InstanceAppOnboarding } from "../instance-setup/app-onboarding.js";
import { TRUSTED_REQUEST_ORIGIN_HEADER } from "../http/request-origin.js";
import type { InvitationMailer, VerificationMailer } from "../invitations/index.js";
import { reportFailure } from "../failures/index.js";
import {
  ClientAuthorization,
  HUB_ACCESS_SCOPE,
  HUB_AUTHORIZATION_SCOPES,
  HUB_ORGANIZATION_CLAIM,
  CLISBOT_CLIENT_ID,
} from "./client-authorization.js";
import type { HubDeviceAccess } from "../device-access/index.js";
import { withDeviceAccess } from "../device-access/auth-server.js";
import { currentAccountSession } from "../device-access/account-sessions.js";
import { accountHubDiscovery } from "./web-clients.js";

export interface AuthServer {
  googleClientId?: string;
  /** Reuses Better Auth's configured provider before allocating single-use login state. */
  verifyGoogleIdToken?(idToken: string, nonce: string): Promise<boolean>;
  signInGoogleToken?(
    data: { idToken: string; nonce: string; invitationId?: string; claimInstance?: boolean },
    headers: Headers,
  ): Promise<Response>;
  deviceId?(request: Request): Promise<string | undefined>;
  deviceSocket?(request: Request, id: string, disconnect: () => void): Promise<() => void>;
  handle(request: Request): Promise<Response>;
  browserAccount?(request: Request): Promise<Response>;
  signInEmail?(data: { email: string; password: string }, headers: Headers): Promise<void>;
  signUpEmail?(
    data: { name: string; email: string; password: string },
    headers: Headers,
    invitationId?: string,
  ): Promise<void>;
  signOut?(headers: Headers): Promise<void>;
  changePassword?(
    data: { currentPassword: string; newPassword: string },
    headers: Headers,
  ): Promise<void>;
  /** Creates the first operator on a pristine instance and signs the browser in. */
  claimInstance?(operator: InitialOperator, headers: Headers): Promise<InstanceClaim>;
  completeAppOnboarding?(request: Request): Promise<void>;
  resources(
    request: Request,
    organizations: OrganizationResources,
  ): Promise<OrganizationResourceReader>;
  resolveOrganizationAccess(request: Request): Promise<OrganizationAccessValue>;
  resolveAccount(request: Request): Promise<AccountAccessValue>;
  rejectCookieMutation(request: Request): Response | undefined;
  initialize?(): Promise<void>;
  apiKeys?: OrganizationApiKeys;
  cliCredentials?: OrganizationCliCredentials;
  publicCredentials?: PublicCredentialAuthenticator;
  close(): Promise<void>;
}

interface AuthServerOptions {
  deviceAccess?: HubDeviceAccess;
  database: DatabaseRuntime;
  locks: Locks;
  /** Owned by the composition root, injected here — auth consumes entitlements, never owns them. */
  entitlements: EntitlementsService;
  secret: string;
  baseURL: string;
  trustedBrowserOrigins?: () => readonly string[];
  policy?: InstanceAuthPolicy;
  trustedClientIpHeader?: string;
  /** How a new organization is provisioned. Defaults to unlimited (self-hosted); the composition
   * root passes a billing-backed resolver when Stripe is configured. */
  provisioningEntitlements?: ProvisioningEntitlementResolver;
  /** Post-commit hook fired when a membership change alters an organization's seat count. The
   * composition root wires billing's seat-quantity reporter here; undefined self-hosted. */
  onMembershipChanged?: (organizationId: string) => Promise<void>;
  /** Post-commit security hook for role and Team changes that alter effective Access. */
  onOrganizationAccessChanged?: (organizationId: string) => Promise<void>;
  /** Optional post-commit delivery for organization invitations. */
  invitationMailer?: InvitationMailer;
  /** Optional instance-wide recovery secret; absent disables recovery. */
  masterPassword?: string | undefined;
  /** Google sign-in client credentials; absent disables the Google provider. */
  google?: GoogleAuthConfig;
  /** Public ID-token audience, used only with protected device entry; no client secret required. */
  googleIdToken?: GoogleIdTokenConfig;
  /** Hosts a profile image URL may point at; defaults to `DEFAULT_PROFILE_IMAGE_HOSTS`. */
  profileImageHosts?: readonly string[];
  /** Registration link delivery; required for email domain self-registration. */
  verificationMailer?: VerificationMailer;
}

const sessionSchema = z.object({
  session: z
    .object({
      id: z.string(),
      userId: z.string(),
      activeOrganizationId: z.string().nullable().optional(),
    })
    .passthrough(),
  user: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      image: z.string().nullable().optional(),
      mustChangePassword: z.boolean().optional(),
      isInstanceOperator: z.boolean().optional(),
    })
    .passthrough(),
});

const RAW_PRODUCT_PATHS = new Set([
  "/api/auth/get-session",
  "/api/auth/sign-up/email",
  "/api/auth/sign-in/email",
  "/api/auth/sign-out",
  "/api/auth/change-password",
]);

const claimInstanceBody = z
  .object({
    email: z.string().email(),
    password: z.string().min(PASSWORD_MIN_LENGTH),
  })
  .strict();

/** BetterAuth remains the single owner of Team CRUD and Team membership. */
const TEAM_AUTH_PATHS = new Set([
  "/api/auth/organization/create-team",
  "/api/auth/organization/update-team",
  "/api/auth/organization/remove-team",
  "/api/auth/organization/list-teams",
  "/api/auth/organization/list-user-teams",
  "/api/auth/organization/list-team-members",
  "/api/auth/organization/add-team-member",
  "/api/auth/organization/remove-team-member",
]);

const TEAM_AUTH_MUTATION_PATHS = new Set([
  "/api/auth/organization/create-team",
  "/api/auth/organization/update-team",
  "/api/auth/organization/remove-team",
  "/api/auth/organization/add-team-member",
  "/api/auth/organization/remove-team-member",
]);

export function createAuthServer(options: AuthServerOptions): AuthServer {
  // Hub clients and discovery identify the resource by origin. Startup serializes
  // baseURL with a trailing slash, which is a different OAuth audience string.
  const oauthOrigin = new URL(options.baseURL).origin;
  const database = options.database.drizzle();
  const passwordRecovery = new MasterPasswordReset(
    options.database,
    options.masterPassword,
    options.deviceAccess?.accountSessions,
  );
  const policy = options.policy ?? defaultInstanceAuthPolicy();
  const google = options.deviceAccess ? (options.googleIdToken ?? options.google) : options.google;
  const provisioningEntitlements =
    options.provisioningEntitlements ?? (() => Promise.resolve(UNLIMITED_PROVISIONING));
  const apiKeys = new OrganizationApiKeys(options.database, options.locks);
  const cliCredentials = new OrganizationCliCredentials(options.database);
  const publicCredentials = new PublicCredentialAuthenticator(apiKeys, cliCredentials);
  const credentialIdentity = new CredentialIdentity(
    options.database,
    publicCredentials,
    options.baseURL,
  );
  const instanceSetup = new InstanceSetup({
    database: options.database,
    policy,
    provisioningEntitlements,
    ...(options.deviceAccess
      ? {
          authorizeInteractiveClaim: (
            transaction: import("../db/runtime/index.js").TransactionHandle,
          ) => options.deviceAccess!.authorizeOwnerSetup(transaction),
        }
      : {}),
  });
  const registration = composeRegistration({
    database: options.database,
    locks: options.locks,
    policy,
    baseURL: options.baseURL,
    provisioningEntitlements,
    google,
    ...(options.deviceAccess ? { sessions: options.deviceAccess.accountSessions } : {}),
    mailer: options.verificationMailer,
    instanceSetup,
    profileImageHosts: options.profileImageHosts ?? DEFAULT_PROFILE_IMAGE_HOSTS,
    ...(options.onMembershipChanged === undefined
      ? {}
      : { onMembershipChanged: options.onMembershipChanged }),
    ...(options.onOrganizationAccessChanged === undefined
      ? {}
      : { onOrganizationAccessChanged: options.onOrganizationAccessChanged }),
  });
  const appOnboarding = new InstanceAppOnboarding(options.database);
  const clientAuthorization = new ClientAuthorization(options.database);
  const authSchema = {
    user: schema.users,
    session: schema.sessions,
    account: schema.accounts,
    verification: schema.verifications,
    organization: schema.organizations,
    member: schema.members,
    invitation: schema.invitations,
    team: schema.teams,
    teamMember: schema.teamMembers,
    oauthClient: schema.oauthClients,
    oauthRefreshToken: schema.oauthRefreshTokens,
    oauthAccessToken: schema.oauthAccessTokens,
    oauthConsent: schema.oauthConsents,
    jwks: schema.authSigningKeys,
  };
  const oauthProducts = oauthProductSession(options.database);
  const auth = betterAuth({
    baseURL: options.baseURL,
    trustedOrigins: () => [oauthOrigin, ...(options.trustedBrowserOrigins?.() ?? [])],
    secret: options.secret,
    ...(options.trustedClientIpHeader === undefined
      ? {}
      : {
          advanced: {
            ipAddress: {
              ipAddressHeaders: [options.trustedClientIpHeader],
            },
          },
        }),
    database: drizzleAdapter(database, { provider: "pg", schema: authSchema }),
    emailAndPassword: { enabled: true, minPasswordLength: PASSWORD_MIN_LENGTH },
    ...registration.betterAuthOptions,
    user: {
      additionalFields: {
        mustChangePassword: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
        // The instance operator flag: read into the session so cross-org operator authorization
        // resolves from it. Granted only by instance setup or SQL — never client input — so
        // `input: false` keeps it off every sign-up/update body. Threaded like mustChangePassword.
        isInstanceOperator: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
      },
    },
    plugins: [
      clisbotOrganizationPlugin(),
      jwt({
        jwt: { issuer: oauthOrigin, audience: oauthOrigin },
      }),
      oauthProvider({
        loginPage: "/",
        consentPage: "/",
        scopes: [...HUB_AUTHORIZATION_SCOPES],
        validAudiences: [oauthOrigin],
        cachedTrustedClients: new Set([CLISBOT_CLIENT_ID]),
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: 3600,
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        postLogin: {
          page: "/",
          async shouldRedirect({ user, session }) {
            if (user["mustChangePassword"] === true) return true;
            const organizationId = activeOrganizationId(session);
            if (organizationId === null) return true;
            return (await clientAuthorization.membership(user.id, organizationId)) === null;
          },
          async consentReferenceId({ user, session }) {
            const organizationId = activeOrganizationId(session);
            if (
              organizationId === null ||
              (await clientAuthorization.membership(user.id, organizationId)) === null
            ) {
              throw new APIError("FORBIDDEN", { error: "organization_required" });
            }
            return organizationId;
          },
        },
        customAccessTokenClaims({ referenceId }) {
          return referenceId === undefined ? {} : { [HUB_ORGANIZATION_CLAIM]: referenceId };
        },
      }),
      oauthProducts.plugin,
      tanstackStartCookies(),
    ],
  });
  const verifyAccessToken = oauthProviderResourceClient(auth).getActions().verifyAccessToken;
  const browserSessions = {
    async read(headers: Headers): Promise<AccountSession | undefined> {
      const value = await auth.api.getSession({ headers });
      const parsed = sessionSchema.safeParse(value);
      if (!parsed.success) return undefined;
      return {
        sessionId: parsed.data.session.id,
        userId: parsed.data.user.id,
        name: parsed.data.user.name,
        email: parsed.data.user.email,
        image: parsed.data.user.image ?? null,
        activeOrganizationId: parsed.data.session.activeOrganizationId ?? null,
        mustChangePassword: parsed.data.user.mustChangePassword ?? false,
        isInstanceOperator: parsed.data.user.isInstanceOperator ?? false,
      };
    },
  };
  const accountSessions = {
    async read(headers: Headers): Promise<AccountSession | undefined> {
      const browserSession = await browserSessions.read(headers);
      if (browserSession !== undefined) return browserSession;
      const authorization = headers.get("authorization");
      if (authorization === null || !authorization.startsWith("Bearer ")) return undefined;
      const token = authorization.slice("Bearer ".length).trim();
      if (token.length === 0) return undefined;
      try {
        const payload = await verifyAccessToken(token, {
          // The resource client defaults to /jwks; Hub auth is mounted under /api/auth.
          jwksUrl: new URL("/api/auth/jwks", options.baseURL).href,
          verifyOptions: {
            audience: oauthOrigin,
            issuer: oauthOrigin,
          },
          scopes: [HUB_ACCESS_SCOPE],
        });
        if (payload["azp"] !== CLISBOT_CLIENT_ID || typeof payload.sub !== "string")
          return undefined;
        if (!(await recoverySessionValid(options.database, payload.sub, payload["sid"])))
          return undefined;
        if (
          options.deviceAccess &&
          !(await currentAccountSession(options.database, payload.sub, payload["sid"]))
        )
          return undefined;
        const organizationId = payload[HUB_ORGANIZATION_CLAIM];
        if (typeof organizationId !== "string" || organizationId.length === 0) return undefined;
        const membership = await clientAuthorization.membership(payload.sub, organizationId);
        if (membership === null || membership.must_change_password) return undefined;
        return {
          sessionId: typeof payload["sid"] === "string" ? payload["sid"] : `oauth:${payload.sub}`,
          userId: membership.user_id,
          name: membership.name,
          email: membership.email,
          image: membership.image,
          activeOrganizationId: organizationId,
          mustChangePassword: false,
          isInstanceOperator: membership.is_instance_operator,
        };
      } catch {
        return undefined;
      }
    },
  };
  const sessions = {
    async read(headers: Headers): Promise<AccountSession | undefined> {
      const account = await accountSessions.read(headers);
      return options.deviceAccess ? options.deviceAccess.resolveSession(headers, account) : account;
    },
  };
  const access = new OrganizationAccess({
    pool: options.database,
    locks: options.locks,
    sessions,
    baseURL: options.baseURL,
    policy,
    apiKeys,
    cliCredentials,
    entitlements: options.entitlements,
    instanceSetup,
    appOnboarding,
    provisioningEntitlements,
    ...(options.onMembershipChanged === undefined
      ? {}
      : { onMembershipChanged: options.onMembershipChanged }),
    ...(options.onOrganizationAccessChanged === undefined
      ? {}
      : { onOrganizationAccessChanged: options.onOrganizationAccessChanged }),
    ...(options.invitationMailer === undefined
      ? {}
      : { invitationMailer: options.invitationMailer }),
    googleSignIn: registration.googleSignIn,
    emailRegistration: registration.emailRegistration,
  });
  const browserOrigin = new URL(options.baseURL).origin;
  const registrationRoutes = registration.routes({
    handler: (request) => auth.handler(request),
    rejectCookieMutation: (request) =>
      rejectCrossOriginCookieMutation(request, requestBrowserOrigin(request, browserOrigin)),
    async createVerifiedAccount(body, headers) {
      const created = await runInRegistrationScope({ passwordAdmission: "verifiedEmail" }, () =>
        auth.api.signUpEmail({ body, headers, returnHeaders: true }),
      );
      return created.headers;
    },
  });

  const server: AuthServer = {
    ...(google ? { googleClientId: google.clientId } : {}),
    async verifyGoogleIdToken(idToken, nonce) {
      if (!google) return false;
      const provider = (await auth.$context).socialProviders.find(
        (candidate) => candidate.id === "google",
      );
      return (await provider?.verifyIdToken?.(idToken, nonce)) === true;
    },
    async signInGoogleToken(data, headers) {
      if (!google) return Response.json({ error: "google_not_configured" }, { status: 409 });
      const body = {
        provider: "google",
        idToken: { token: data.idToken, nonce: data.nonce },
        disableRedirect: true,
      };
      return runInRegistrationScope(
        {
          googleFlow: {
            invitationId: data.invitationId,
            claimInstance: data.claimInstance === true,
          },
        },
        () =>
          auth.handler(
            new Request(new URL("/api/auth/sign-in/social", options.baseURL), {
              method: "POST",
              headers,
              body: JSON.stringify(body),
            }),
          ),
      );
    },
    handle(request) {
      const path = new URL(request.url).pathname;
      const discovery = accountHubDiscovery(
        request,
        options.baseURL,
        Boolean(options.deviceAccess),
      );
      if (discovery) return Promise.resolve(discovery);
      const registrationResponse = registrationRoutes.handle(path, request);
      if (registrationResponse !== undefined) return registrationResponse;
      if (path.startsWith("/api/auth/clisbot/")) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        if (path === MASTER_PASSWORD_RESET_PATH) return passwordRecovery.handle(request);
        if (path === CREDENTIAL_IDENTITY_PATH) return credentialIdentity.handle(request);
        if (path === "/api/auth/clisbot/claim-instance") {
          return claimInstanceRequest(request);
        }
        return access.handle(request);
      }
      if (path === "/api/auth/sign-up/email") {
        return registration.admission
          .handleSignUp(request, (admittedRequest) => auth.handler(admittedRequest))
          .catch((error: unknown) => {
            if (error instanceof RegistrationAdmissionError) {
              return Response.json({ error: "registration_closed" }, { status: 403 });
            }
            throw error;
          });
      }
      if (path === "/api/auth/change-password") {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return changePassword(request);
      }
      if (path === UPDATE_USER_PATH || path === UPDATE_ORGANIZATION_PATH) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        return rejected === undefined ? productHandler(request) : Promise.resolve(rejected);
      }
      if (TEAM_AUTH_PATHS.has(path)) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return (async () => {
          const session = TEAM_AUTH_MUTATION_PATHS.has(path)
            ? await sessions.read(request.headers)
            : undefined;
          const response = await productHandler(request);
          const organizationId = session?.activeOrganizationId;
          if (response.ok && organizationId !== null && organizationId !== undefined) {
            try {
              await options.onOrganizationAccessChanged?.(organizationId);
            } catch (error) {
              reportFailure(error, {
                operation: "auth.organization.access-change.notify",
                component: "auth",
                organizationId,
              });
            }
          }
          return response;
        })();
      }
      if (path.startsWith("/api/auth/oauth2/") || path === "/api/auth/jwks") {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return auth.handler(request);
      }
      if (!RAW_PRODUCT_PATHS.has(path)) {
        return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
      }
      return auth.handler(request);
    },
    browserAccount: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/change-password") {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        return rejected === undefined ? changePassword(request) : Promise.resolve(rejected);
      }
      return access.handle(request);
    },
    async signInEmail(data, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const signedIn = await auth.api.signInEmail({ body: data, headers, returnHeaders: true });
      await options.deviceAccess?.completeAccountAction(signedIn.headers);
    },
    async signUpEmail(data, headers, invitationId) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await registration.admission.withAdmission(data.email, invitationId, async () => {
        const signedUp = await auth.api.signUpEmail({ body: data, headers, returnHeaders: true });
        await options.deviceAccess?.completeAccountAction(signedUp.headers);
      });
    },
    async claimInstance(operator, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const result = await claimAndSignIn(operator, headers);
      if (result.headers) await options.deviceAccess?.completeAccountAction(result.headers);
      return result.claim;
    },
    async completeAppOnboarding(request) {
      const rejected = rejectCrossOriginCookieMutation(
        request,
        requestBrowserOrigin(request, browserOrigin),
      );
      if (rejected !== undefined) throw new Error("invalid origin");
      const account = await access.account(request);
      if (!account.isInstanceOperator) throw new Error("forbidden");
      await appOnboarding.complete();
    },
    async signOut(headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.signOut({ headers });
    },
    async changePassword(data, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const session = await sessions.read(headers);
      if (session === undefined) throw new Error("unauthenticated");
      await auth.api.changePassword({
        body: { ...data, revokeOtherSessions: !options.deviceAccess },
        headers,
      });
      await options.deviceAccess?.accountSessions.revokeAccount(session.userId, session.sessionId);
      await options.database.query(
        `update "user" set must_change_password = false, updated_at = now() where id = $1`,
        [session.userId],
      );
    },
    async resources(request, organizations) {
      return access.resources(request, organizations);
    },
    resolveOrganizationAccess: (request) => access.resolve(request),
    resolveAccount: (request) => access.account(request),
    rejectCookieMutation: (request) =>
      rejectCrossOriginCookieMutation(request, requestBrowserOrigin(request, browserOrigin)),
    async initialize() {
      await instanceSetup.initializeFromPolicy();
      await options.deviceAccess?.initialize(await provisioningEntitlements());
      await clientAuthorization.initialize();
    },
    apiKeys,
    cliCredentials,
    publicCredentials,
    close: () => Promise.resolve(),
  };
  return options.deviceAccess ? withDeviceAccess(server, options.deviceAccess) : server;

  async function claimInstanceRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    try {
      requireBrowserOrigin(request.headers, requestBrowserOrigin(request, browserOrigin));
    } catch {
      return authBoundaryError("Invalid origin", "INVALID_ORIGIN");
    }
    const parsed = claimInstanceBody.safeParse(
      await request
        .clone()
        .json()
        .then((value: unknown) => value)
        .catch(() => undefined),
    );
    if (!parsed.success) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const { claim, headers } = await claimAndSignIn(parsed.data, request.headers);
    return Response.json({ state: claim.status }, headers === undefined ? undefined : { headers });
  }

  async function claimAndSignIn(
    operator: InitialOperator,
    headers: Headers,
  ): Promise<{ claim: InstanceClaim; headers?: Headers }> {
    const claim = await instanceSetup.claim(operator);
    if (claim.status !== "claimed") return { claim };
    // The account exists and owns the instance the moment the claim commits; signing in here
    // is what turns that into the operator's browser session. A failure past this point costs
    // them a sign-in, never the claim.
    const signedIn = await auth.api.signInEmail({
      body: { email: operator.email, password: operator.password },
      headers,
      returnHeaders: true,
    });
    return { claim, headers: signedIn.headers };
  }

  async function productHandler(request: Request): Promise<Response> {
    if (
      options.deviceAccess ||
      !request.headers.get("authorization")?.startsWith("Bearer ") ||
      request.headers.has("cookie")
    )
      return auth.handler(request);
    const account = await accountSessions.read(request.headers);
    if (!account) return Response.json({ error: "unauthenticated" }, { status: 401 });
    return oauthProducts.handle(request, account, (authorized) => auth.handler(authorized));
  }

  async function changePassword(request: Request): Promise<Response> {
    const session = await sessions.read(request.headers);
    const body = await request
      .clone()
      .json()
      .then((value: unknown) => value)
      .catch(() => undefined);
    const response =
      typeof body === "object" && body !== null
        ? await productHandler(
            new Request(request.url, {
              method: "POST",
              headers: request.headers,
              body: JSON.stringify({ ...body, revokeOtherSessions: !options.deviceAccess }),
            }),
          )
        : await productHandler(request);
    if (response.ok && session !== undefined) {
      await options.deviceAccess?.accountSessions.revokeAccount(session.userId, session.sessionId);
      await options.database.query(`update "user" set must_change_password = false where id = $1`, [
        session.userId,
      ]);
    }
    return response;
  }
}

function requestBrowserOrigin(request: Request, fallback: string): string {
  return headersBrowserOrigin(request.headers, fallback);
}

function activeOrganizationId(session: Record<string, unknown>): string | null {
  const value = session["activeOrganizationId"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function headersBrowserOrigin(headers: Headers, fallback: string): string {
  const trusted = headers.get(TRUSTED_REQUEST_ORIGIN_HEADER);
  if (trusted === null) return fallback;
  const url = new URL(trusted);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid trusted request origin");
  }
  return url.origin;
}

function requireBrowserOrigin(headers: Headers, browserOrigin: string): void {
  const suppliedOrigin = headers.get("origin") ?? headers.get("referer");
  if (suppliedOrigin === null || suppliedOrigin === "null") throw new Error("invalid origin");
  try {
    if (new URL(suppliedOrigin).origin === browserOrigin) return;
  } catch {
    // Invalid browser origins are rejected below.
  }
  throw new Error("invalid origin");
}

function rejectCrossOriginCookieMutation(
  request: Request,
  browserOrigin: string,
): Response | undefined {
  if (
    ["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase()) ||
    !request.headers.has("cookie")
  ) {
    return undefined;
  }
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return authBoundaryError(
      "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
      "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
    );
  }
  const suppliedOrigin = request.headers.get("origin") ?? request.headers.get("referer");
  if (suppliedOrigin === null || suppliedOrigin === "null") {
    return authBoundaryError("Missing or null Origin", "MISSING_OR_NULL_ORIGIN");
  }
  try {
    if (new URL(suppliedOrigin).origin === browserOrigin) return undefined;
  } catch {
    // Invalid browser origins fail through the same public boundary as hostile origins.
  }
  return authBoundaryError("Invalid origin", "INVALID_ORIGIN");
}

function authBoundaryError(message: string, code: string): Response {
  return Response.json({ message, code }, { status: 403 });
}
