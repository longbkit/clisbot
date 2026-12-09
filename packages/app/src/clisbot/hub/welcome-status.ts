import { i18n } from "@/i18n/i18next";
import {
  hubHostOfferHint,
  hubHostStatusPresentation,
  type HubHostOnboardingItem,
} from "./host-onboarding";

/** What the Welcome card offers: sign-in, instance setup, or a signed-in status line. */
export type HubWelcomeCard =
  | { kind: "hidden" }
  | { kind: "chooseHub" }
  | { kind: "signedOut" }
  | { kind: "setupRequired" }
  | { kind: "status"; view: HubWelcomeStatusView };

export type HubWelcomeAction = "account" | "refreshHosts" | "retryAccount" | "retrySynchronization";

export interface HubWelcomeStatusView {
  tone: "muted" | "warning" | "error" | "success";
  badge: string;
  message: string;
  actions: readonly HubWelcomeAction[];
  /**
   * The action to take next, rendered as an ordinary button. Welcome has no accent: the Hub card
   * sits below the user's own computer, and both offer choices, not one CTA (`docs/design.md`).
   */
  primaryAction: HubWelcomeAction | null;
}

export interface HubWelcomeCardInput {
  enabled: boolean;
  loading: boolean;
  /** `hub.state.status`, or `null` while the account state is unknown. */
  status: string | null;
  /** Error message when the Hub account state could not be loaded. */
  error: string | null;
  items: readonly HubHostOnboardingItem[];
  hostsPending: boolean;
  hostsFailed: boolean;
  /** Whether this Member may enroll a Host of their own through the CLI. */
  canAddHost: boolean;
  synchronizationFailure: { label: string; message: string } | null;
}

export function resolveHubWelcomeCard(input: HubWelcomeCardInput): HubWelcomeCard {
  // No account target yet: the universal app still offers the existing Hubs selector.
  if (!input.enabled) return { kind: "chooseHub" };
  if (input.loading) return { kind: "hidden" };
  if (input.status === null) return { kind: "status", view: accountUnavailableView(input.error) };
  if (input.status === "signedOut") return { kind: "signedOut" };
  if (input.status === "instanceSetupRequired") return { kind: "setupRequired" };
  if (input.status !== "active") {
    return {
      kind: "status",
      view: {
        tone: "warning",
        badge: i18n.t("hub.account.welcome.badges.actionNeeded"),
        message: accountStepMessage(input.status),
        actions: ["account"],
        primaryAction: "account",
      },
    };
  }
  return { kind: "status", view: signedInHostView(input) };
}

function accountUnavailableView(error: string | null): HubWelcomeStatusView {
  const detail = error?.trim();
  return {
    tone: "error",
    badge: i18n.t("hub.account.welcome.badges.error"),
    message: detail ? detail : i18n.t("hub.account.welcome.accountFailed"),
    actions: ["retryAccount", "account"],
    primaryAction: "retryAccount",
  };
}

function accountStepMessage(status: string): string {
  if (status === "organizationRequired")
    return i18n.t("hub.account.welcome.steps.organizationRequired");
  if (status === "appSetupRequired") return i18n.t("hub.account.welcome.steps.appSetupRequired");
  if (status === "passwordChangeRequired")
    return i18n.t("hub.account.welcome.steps.passwordChangeRequired");
  return i18n.t("hub.account.welcome.steps.finishSigningIn");
}

/**
 * One usable Host outranks every whole-account complaint: a stale list error or a second Host that
 * failed to save must not read as "nothing works" while the app is opening a Host that does.
 */
function signedInHostView(input: HubWelcomeCardInput): HubWelcomeStatusView {
  const online = input.items.find((item) => item.status === "online");
  if (online) return onlineView(online);
  const failure = input.synchronizationFailure;
  if (failure) {
    return {
      tone: "error",
      badge: i18n.t("hub.account.welcome.badges.error"),
      message: i18n.t("hub.account.welcome.connectFailed", {
        label: failure.label,
        message: failure.message,
      }),
      actions: ["retrySynchronization", "account"],
      primaryAction: "retrySynchronization",
    };
  }
  if (input.hostsFailed) {
    return {
      tone: "error",
      badge: i18n.t("hub.account.welcome.badges.error"),
      message: i18n.t("hub.account.welcome.hostsFailed"),
      actions: ["refreshHosts", "account"],
      primaryAction: "refreshHosts",
    };
  }
  if (input.items.length === 0) {
    return input.hostsPending ? loadingView() : noHostView(input.canAddHost);
  }
  return hostProgressView(input.items);
}

function loadingView(): HubWelcomeStatusView {
  return {
    tone: "muted",
    badge: i18n.t("hub.account.welcome.badges.loading"),
    message: i18n.t("hub.account.welcome.loadingHosts"),
    actions: [],
    primaryAction: null,
  };
}

function noHostView(canAddHost: boolean): HubWelcomeStatusView {
  return {
    tone: "warning",
    badge: i18n.t("hub.account.welcome.badges.noHost"),
    message: canAddHost
      ? i18n.t("hub.account.welcome.noHostCanAdd")
      : i18n.t("hub.account.welcome.noHostAskAccess"),
    actions: ["refreshHosts", "account"],
    primaryAction: null,
  };
}

/** Naming the Host that is about to open, without claiming this card is the one opening it. */
function onlineView(item: HubHostOnboardingItem): HubWelcomeStatusView {
  return {
    tone: "success",
    badge: hubHostStatusPresentation("online").label,
    message: i18n.t("hub.account.welcome.hostConnected", { label: item.label }),
    actions: ["account"],
    primaryAction: null,
  };
}

/** The furthest-along Host decides the line: one arriving Host is worth waiting for. */
function hostProgressView(items: readonly HubHostOnboardingItem[]): HubWelcomeStatusView {
  const arriving = items.find(
    (item) => item.status === "registering" || item.status === "connecting",
  );
  if (arriving) {
    const presentation = hubHostStatusPresentation(arriving.status);
    return {
      tone: presentation.variant,
      badge: presentation.label,
      message: i18n.t("hub.account.welcome.connectingTo", { label: arriving.label }),
      actions: ["account"],
      primaryAction: null,
    };
  }
  return stalledView(items);
}

/**
 * Nothing is arriving. A Host with no published connection offer has its own next step, which
 * Settings → Account already words; one whose connection is down needs a reconnect instead.
 */
function stalledView(items: readonly HubHostOnboardingItem[]): HubWelcomeStatusView {
  const item = items.find((candidate) => candidate.serverId === null) ?? items[0];
  if (item === undefined) return loadingView();
  const presentation = hubHostStatusPresentation(item.status);
  return {
    tone: presentation.variant === "muted" ? "warning" : presentation.variant,
    badge: presentation.label,
    message:
      item.serverId === null
        ? i18n.t("hub.account.welcome.hostHint", {
            label: item.label,
            hint: hubHostOfferHint(item.status),
          })
        : i18n.t("hub.account.welcome.cannotReach", { label: item.label }),
    actions: ["refreshHosts", "account"],
    primaryAction: null,
  };
}
