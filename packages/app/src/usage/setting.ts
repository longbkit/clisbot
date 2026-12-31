import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSessionStore } from "@/stores/session-store";

/** Host policy comes from the live daemon config replica. */
export function useUsageSetting(serverId: string | null) {
  // Some released Hosts advertise the switch to every session, including project members.
  const supported = useSessionStore((state) => {
    const info = serverId ? state.sessions[serverId]?.serverInfo : undefined;
    return Boolean(
      info?.features?.usageSetting &&
      info.permissions?.includes("daemon.manage") &&
      info.permissions.includes("daemon.read"),
    );
  });
  const { config, patchConfig, loadError, retryLoad } = useDaemonConfig(
    supported ? serverId : null,
  );
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => patchConfig({ usage: { enabled } }),
  });
  const setEnabled = mutation.mutate;
  const turnOn = useCallback(() => setEnabled(true), [setEnabled]);
  return {
    supported,
    error: mutation.error,
    loadError: supported && config === null ? loadError : null,
    retryLoad,
    // COMPAT(usageSetting): added in v0.14, remove after 2027-05-01.
    enabled: !supported || (config !== null && config.usage?.enabled !== false),
    ready: !supported || config !== null,
    setEnabled,
    turnOn,
  };
}
