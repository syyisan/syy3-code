import type {
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  RemoteOpenUnavailableReason,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleHelpIcon, RefreshCwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { create } from "zustand";

import { announce } from "~/lib/announce";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { useRemoteOpenState } from "../../remoteOpen";
import { useEnvironment } from "../../state/environments";
import { CommandBlock } from "../CommandBlock";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { MenuItem, MenuItemLabel } from "../ui/menu";

const useRemoteOpenSetupStore = create<{ readonly environmentId: EnvironmentId | null }>(() => ({
  environmentId: null,
}));

/** Opens the SSH setup guide for an environment editors cannot reach. */
export function openRemoteOpenSetup(environmentId: EnvironmentId): void {
  useRemoteOpenSetupStore.setState({ environmentId });
}

type RecheckOutcome = "idle" | "checking" | "found" | "not-found" | "failed";

/**
 * Asks the host to probe again over the connection already open. A changed result also arrives
 * on the config stream, so every "Open in" control updates without a reconnect.
 */
function useRemoteOpenRecheck(environmentId: EnvironmentId) {
  const gt = useGT();
  const refresh = useAtomCommand(serverEnvironment.refreshRemoteOpenTargets, {
    reportFailure: false,
  });
  const allowed = useAtomValue(
    serverEnvironment.refreshRemoteOpenTargets.permissionAtom(environmentId),
  );
  // Only servers that report a probe status know this request.
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.remoteOpenStatus !== undefined;
  const [outcome, setOutcome] = useState<RecheckOutcome>("idle");

  const recheck = async () => {
    setOutcome("checking");
    const result = await refresh({ environmentId, input: {} });
    const next: RecheckOutcome =
      result._tag !== "Success"
        ? "failed"
        : result.value.targets.length > 0
          ? "found"
          : "not-found";
    setOutcome(next);
    announce(
      next === "found"
        ? gt("SSH route found")
        : next === "not-found"
          ? gt("Still no SSH route")
          : gt("Could not check for an SSH route"),
    );
  };

  return { canRecheck: allowed && supported, outcome, recheck };
}

/** The "Open in" menu's rows for an environment with no SSH route: why, how to fix it, check again. */
export function RemoteOpenUnavailableMenuItems({
  environmentId,
  density,
}: {
  readonly environmentId: EnvironmentId;
  readonly density: "default" | "touch";
}) {
  const gt = useGT();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;
  const { canRecheck, outcome, recheck } = useRemoteOpenRecheck(environmentId);
  const status =
    outcome === "checking"
      ? gt("Checking for an SSH route…")
      : outcome === "not-found"
        ? gt("Still no SSH route")
        : outcome === "failed"
          ? gt("Could not check for an SSH route")
          : environmentLabel !== null
            ? gt("No SSH route to {environment}", { environment: environmentLabel })
            : gt("No SSH route to this machine");
  return (
    <>
      <MenuItem density={density} disabled>
        {status}
      </MenuItem>
      <MenuItem density={density} onClick={() => openRemoteOpenSetup(environmentId)}>
        <CircleHelpIcon aria-hidden="true" />
        <MenuItemLabel>{gt("How to set up SSH…")}</MenuItemLabel>
      </MenuItem>
      {canRecheck && (
        <MenuItem
          closeOnClick={false}
          density={density}
          disabled={outcome === "checking"}
          onClick={() => void recheck()}
        >
          <RefreshCwIcon aria-hidden="true" />
          <MenuItemLabel>{gt("Check again")}</MenuItemLabel>
        </MenuItem>
      )}
    </>
  );
}

// The capability name's four tildes are easy to lose when retyping, hence the copy buttons.
const WINDOWS_INSTALL = "Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0";
const WINDOWS_INSTALL_DISM =
  "dism /Online /Add-Capability /CapabilityName:OpenSSH.Server~~~~0.0.1.0";
const WINDOWS_START = "Start-Service sshd";
const WINDOWS_AUTOSTART = "Set-Service -Name sshd -StartupType Automatic";
const WINDOWS_FIREWALL_CHECK =
  "Get-NetFirewallRule -Name *OpenSSH-Server* | Select-Object Name, Enabled, Profile";
const WINDOWS_FIREWALL_ADD =
  "New-NetFirewallRule -Name OpenSSH-Server-In-TCP -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22";
const WINDOWS_ADMIN_KEYS_PATH = "C:\\ProgramData\\ssh\\administrators_authorized_keys";
const WINDOWS_USER_KEYS_PATH = "C:\\Users\\<name>\\.ssh\\authorized_keys";
// Not a key-shaped example: run as copied, it must not look like it worked.
const WINDOWS_ADD_KEY = `Add-Content -Path ${WINDOWS_ADMIN_KEYS_PATH} -Value '<paste the line from your .pub file here>'`;
// SIDs for Administrators and SYSTEM: the group names are localized and fail on non-English Windows.
const WINDOWS_KEY_ACL = `icacls ${WINDOWS_ADMIN_KEYS_PATH} /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F`;
const MACOS_REMOTE_LOGIN = "sudo systemsetup -setremotelogin on";
const LINUX_INSTALL = "sudo apt install openssh-server";
const LINUX_START = "sudo systemctl enable --now ssh";
const TAILSCALE_SSH = "sudo tailscale set --ssh";
const AUTHORIZED_KEYS_PATH = "~/.ssh/authorized_keys";
const SSH_CONFIG_PATH = "~/.ssh/config";
const WINDOWS_PROMPT = ">";

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-sm">{title}</h3>
      {children}
    </section>
  );
}

function Steps({ children }: { readonly children: ReactNode }) {
  return <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm">{children}</ol>;
}

function Step({ children }: { readonly children: ReactNode }) {
  return <li className="flex-col gap-1.5 space-y-1.5 marker:text-muted-foreground">{children}</li>;
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}

function WindowsHostSteps() {
  const gt = useGT();
  return (
    <Steps>
      <Step>
        <p>
          {gt(
            "Open Windows PowerShell 5.1 as administrator and install OpenSSH Server. PowerShell 7 (pwsh) can fail this step with “Class not registered”.",
          )}
        </p>
        <CommandBlock command={WINDOWS_INSTALL} prompt={WINDOWS_PROMPT} wrap />
        <Note>{gt("Or use DISM, which works from any administrator prompt:")}</Note>
        <CommandBlock command={WINDOWS_INSTALL_DISM} prompt={WINDOWS_PROMPT} wrap />
      </Step>
      <Step>
        <p>{gt("Start the SSH server now and every time Windows starts.")}</p>
        <CommandBlock command={WINDOWS_START} prompt={WINDOWS_PROMPT} wrap />
        <CommandBlock command={WINDOWS_AUTOSTART} prompt={WINDOWS_PROMPT} wrap />
      </Step>
      <Step>
        <p>
          {gt(
            "Check that a firewall rule allows SSH on the network profile you connect over (Private or Public).",
          )}
        </p>
        <CommandBlock command={WINDOWS_FIREWALL_CHECK} prompt={WINDOWS_PROMPT} wrap />
        <Note>{gt("If no rule is listed, add one:")}</Note>
        <CommandBlock command={WINDOWS_FIREWALL_ADD} prompt={WINDOWS_PROMPT} wrap />
      </Step>
      <Step>
        <p>
          {gt(
            "Add your public key. Use the key of the computer that runs your editor, and append the single line inside its .pub file. Do not copy the .pub file itself.",
          )}
        </p>
        <Note>
          {gt(
            "For an administrator account, Windows ignores {userFile} and reads {adminFile}, one file with no extension.",
            { userFile: AUTHORIZED_KEYS_PATH, adminFile: WINDOWS_ADMIN_KEYS_PATH },
          )}
        </Note>
        <Note>
          {gt(
            "For a standard account, add the key to {file} instead; the two commands below are only for an administrator account.",
            { file: WINDOWS_USER_KEYS_PATH },
          )}
        </Note>
        <Note>
          {gt("Replace the text in angle brackets with your public key line before you run this.")}
        </Note>
        <CommandBlock command={WINDOWS_ADD_KEY} prompt={WINDOWS_PROMPT} wrap />
        <Note>
          {gt(
            "Then restrict the file's permissions. Without this, the SSH server silently ignores the file and asks for a password. The two IDs are the Administrators group and SYSTEM.",
          )}
        </Note>
        <CommandBlock command={WINDOWS_KEY_ACL} prompt={WINDOWS_PROMPT} wrap />
      </Step>
      <Step>
        <p>
          {gt(
            "If you sign in to Windows with a Microsoft account, your SSH user name is usually the name of your folder under {usersFolder}, not your email address.",
            { usersFolder: "C:\\Users\\" },
          )}
        </p>
      </Step>
    </Steps>
  );
}

function UnixHostSteps({ os }: { readonly os: ExecutionEnvironmentPlatformOs }) {
  const gt = useGT();
  return (
    <Steps>
      {os === "darwin" ? (
        <Step>
          <p>
            {gt(
              "Turn on Remote Login in System Settings > General > Sharing, or run this in Terminal:",
            )}
          </p>
          <CommandBlock command={MACOS_REMOTE_LOGIN} wrap />
        </Step>
      ) : (
        <Step>
          <p>{gt("Install the OpenSSH server and start it:")}</p>
          <CommandBlock command={LINUX_INSTALL} wrap />
          <CommandBlock command={LINUX_START} wrap />
          <Note>
            {gt(
              "These are for Debian and Ubuntu. On Fedora, RHEL, and Arch, install openssh-server with your package manager; the service is named sshd.",
            )}
          </Note>
        </Step>
      )}
      <Step>
        <p>
          {os === "darwin"
            ? gt(
                "Or, if the host runs the open source tailscaled, turn on Tailscale SSH. The Tailscale app from the App Store or the standalone download cannot serve SSH.",
              )
            : gt("Or, if the host is on your tailnet, turn on Tailscale SSH instead:")}
        </p>
        <CommandBlock command={TAILSCALE_SSH} wrap />
      </Step>
      <Step>
        <p>
          {gt(
            "With an SSH server (not Tailscale SSH), add the public key of the computer that runs your editor to {file} on the host.",
            { file: AUTHORIZED_KEYS_PATH },
          )}
        </p>
      </Step>
    </Steps>
  );
}

function useReasonText(): (reason: RemoteOpenUnavailableReason) => string {
  const gt = useGT();
  return (reason) => {
    switch (reason) {
      case "sshd-not-listening":
        return gt("No SSH server is listening on port 22 at an address other computers can reach.");
      case "tailscale-not-running":
        return gt("Tailscale is not running, so the host has no tailnet name to offer.");
      case "tailscale-magicdns-off":
        return gt(
          "Tailscale is running without MagicDNS, so the host has no tailnet name to offer. Turn on MagicDNS in the Tailscale admin console.",
        );
      case "tailscale-ssh-disabled":
        return gt("Tailscale SSH is turned off.");
      case "tailscale-ssh-unsupported-on-windows":
        return gt("Tailscale SSH cannot run on a Windows host, so it needs OpenSSH Server.");
    }
  };
}

function RemoteOpenSetupDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const environmentLabel = useEnvironment(environmentId)?.label ?? null;
  const hostOs =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.platform.os ??
    "unknown";
  const remote = useRemoteOpenState(environmentId);
  const reasonText = useReasonText();
  const { canRecheck, outcome, recheck } = useRemoteOpenRecheck(environmentId);
  const reasons = remote.mode === "remote-unavailable" ? remote.reasons : [];
  const isAvailable = remote.mode === "remote-links";

  const status = isAvailable
    ? gt("SSH route found: {host}. You can open this project in your editor now.", {
        host: remote.host.host,
      })
    : outcome === "checking"
      ? gt("Checking for an SSH route…")
      : outcome === "not-found"
        ? gt("Still no SSH route. The host checked again and found nothing to offer.")
        : outcome === "failed"
          ? gt("Could not check. Make sure the host is connected, then try again.")
          : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {environmentLabel !== null
              ? gt("Set up SSH for {environment}", { environment: environmentLabel })
              : gt("Set up SSH for this machine")}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Editors on this computer open the host's files over SSH. Nothing on the host is changed for you: run these steps there, then check again.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-5">
            {reasons.length > 0 && (
              <Section title={gt("What the host found")}>
                <ul className="flex list-disc flex-col gap-1 pl-5 text-muted-foreground text-sm">
                  {reasons.map((reason) => (
                    <li key={reason}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </Section>
            )}
            <Section
              title={
                hostOs === "windows"
                  ? gt("On the host (Windows)")
                  : hostOs === "darwin"
                    ? gt("On the host (macOS)")
                    : gt("On the host (Linux)")
              }
            >
              {hostOs === "windows" ? <WindowsHostSteps /> : <UnixHostSteps os={hostOs} />}
            </Section>
            <Section title={gt("On this computer")}>
              <Note>
                {gt(
                  "The desktop app uses a Host entry from {file} when its alias or HostName is a full name the host reports, such as its .local or tailnet name. The entry's User and IdentityFile then apply.",
                  { file: SSH_CONFIG_PATH },
                )}
              </Note>
              {hostOs !== "windows" && (
                <Note>
                  {gt(
                    "You can also save an SSH route with the environment: in the desktop app, choose Add route in its route list, then SSH.",
                  )}{" "}
                  <Link to="/settings/connections" className="underline" onClick={onClose}>
                    {gt("Open Environments settings")}
                  </Link>
                </Note>
              )}
            </Section>
          </div>
        </DialogPanel>
        <DialogFooter>
          <p aria-live="polite" className="min-w-0 flex-1 text-muted-foreground text-sm sm:mr-auto">
            {status}
          </p>
          {canRecheck && !isAvailable && (
            <Button
              disabled={outcome === "checking"}
              variant="outline"
              onClick={() => void recheck()}
            >
              <RefreshCwIcon aria-hidden="true" />
              {gt("Check again")}
            </Button>
          )}
          <Button variant={isAvailable ? "default" : "ghost"} onClick={onClose}>
            {gt("Close")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function RemoteOpenSetupDialogHost() {
  const environmentId = useRemoteOpenSetupStore((state) => state.environmentId);
  if (environmentId === null) return null;
  return (
    <RemoteOpenSetupDialog
      key={environmentId}
      environmentId={environmentId}
      onClose={() => useRemoteOpenSetupStore.setState({ environmentId: null })}
    />
  );
}
