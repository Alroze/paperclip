import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { CopyText } from "@/components/CopyText";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "../../lib/utils";

const HELP = {
  overview: "https://bitwarden.com/help/secrets-manager-overview/",
  projects: "https://bitwarden.com/help/projects/",
  machineAccounts: "https://bitwarden.com/help/machine-accounts/",
  accessTokens: "https://bitwarden.com/help/access-tokens/",
};

const TOKEN_FILE_EXAMPLE = [
  "umask 077",
  "mkdir -p ~/.paperclip",
  "cat > ~/.paperclip/bitwarden-token",
  "# paste the access token, press Enter, then Ctrl-D",
].join("\n");

const SYSTEMD_EXAMPLE = [
  "systemctl --user edit paperclipai",
  "",
  "[Service]",
  "Environment=PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE=%h/.paperclip/bitwarden-token",
].join("\n");

const RESTART_EXAMPLE = "paperclipai service restart";

export interface BitwardenSetupHint {
  title: string;
  steps: string[];
}

export function bitwardenSetupHint(message: string | null | undefined): BitwardenSetupHint | null {
  if (!message) return null;
  const text = message.toLowerCase();
  if (text.includes("access token is not configured") || text.includes("missing paperclip_secrets_bitwarden_access_token")) {
    return {
      title: "The server has no access token",
      steps: [
        "Create a machine account access token in Bitwarden.",
        "Set PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE for the Paperclip service and restart it.",
      ],
    };
  }
  if (text.includes("sdk") && (text.includes("not installed") || text.includes("could not be loaded") || text.includes("unsupported"))) {
    return {
      title: "The Bitwarden SDK is not available on this server",
      steps: [
        "Reinstall Paperclip dependencies so the SDK's platform package is present.",
        "The SDK ships for Linux x64 (glibc), macOS and Windows x64 only.",
      ],
    };
  }
  if (text.includes("write access") || text.includes("denied the write")) {
    return {
      title: "The machine account cannot write to the project",
      steps: [
        "In Bitwarden open Secrets Manager, then Machine accounts, then your account.",
        "Under Projects, give it \"Can read, write\" on the project Paperclip should use.",
      ],
    };
  }
  if (text.includes("denied") || text.includes("access_denied") || text.includes("unauthorized") || text.includes("organization")) {
    return {
      title: "Bitwarden rejected the request",
      steps: [
        "Check that the organization ID is the one the machine account belongs to.",
        "Check that the region matches the account (US is bitwarden.com, EU is bitwarden.eu).",
        "Check that the access token has not expired or been revoked, and that the machine account can read at least one project.",
      ],
    };
  }
  return null;
}

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronRight
          className={cn("h-4 w-4 transition-transform motion-reduce:transition-none", open && "rotate-90")}
          aria-hidden
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1.5 space-y-2 border-l border-border pl-4 text-xs text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function Code({ children }: { children: string }) {
  return (
    <div className="relative">
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted py-2 pl-2.5 pr-16 font-mono text-xs text-foreground">
        {children}
      </pre>
      <CopyText
        text={children}
        ariaLabel="Copy command"
        containerClassName="absolute right-1.5 top-1.5"
        className="rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground hover:bg-accent"
      >
        Copy
      </CopyText>
    </div>
  );
}

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
      {children}
    </a>
  );
}

export function BitwardenSetupGuide({ sync }: { sync?: boolean }) {
  return (
    <div className="flex flex-col gap-2" data-testid="bitwarden-setup-guide">
      <Step title="How to set this up in Bitwarden">
        <ol className="list-decimal space-y-2 pl-4">
          <li>
            Secrets Manager must be enabled for your organization (it is a separate subscription from the password manager).{" "}
            <ExternalLink href={HELP.overview}>About Secrets Manager</ExternalLink>. Note which region your account uses:
            US is bitwarden.com, EU is bitwarden.eu. Enter the same region here.
          </li>
          <li>
            Find the organization ID: open Secrets Manager and copy the UUID from the address bar after{" "}
            <code className="font-mono">/organizations/</code>, or from the organization's settings.
          </li>
          <li>
            Optional, for Paperclip to write secrets: create a project (Secrets Manager, Projects, New) for secrets Paperclip
            manages and paste its ID into Project ID. Without a project this vault is link-only: Paperclip can read and link
            existing secrets but cannot create or change any.{" "}
            <ExternalLink href={HELP.projects}>About projects</ExternalLink>
          </li>
          <li>
            Create a machine account (Secrets Manager, Machine accounts, New). Under Projects grant it{" "}
            <strong>Can read</strong> on projects you only want to link, and <strong>Can read, write</strong> on the project above.{" "}
            <ExternalLink href={HELP.machineAccounts}>About machine accounts</ExternalLink>
          </li>
          <li>
            On the machine account open Access tokens and create a token. Copy it right away, since Bitwarden shows it once,
            and note the expiry you choose so you can replace it in time.{" "}
            <ExternalLink href={HELP.accessTokens}>About access tokens</ExternalLink>
          </li>
        </ol>
      </Step>
      <Step title="Put the access token on the server">
        <p>
          The token is never entered in Paperclip. Paperclip reads it from the server environment, so it does not appear in
          this form, the database or any API response. Save it to a file readable only by the service user. Pasting it into{" "}
          <code className="font-mono">cat</code> keeps it out of your shell history, which a command with the token in it would not:
        </p>
        <Code>{TOKEN_FILE_EXAMPLE}</Code>
        <p>
          If you installed Paperclip with <code className="font-mono">paperclipai service install</code>, it runs as a systemd
          user unit named <code className="font-mono">paperclipai</code>. Point it at the file (<code className="font-mono">%h</code>{" "}
          is the service user's home directory; adjust the path if your instance home differs), then restart:
        </p>
        <Code>{SYSTEMD_EXAMPLE}</Code>
        <Code>{RESTART_EXAMPLE}</Code>
        <p>
          With another process manager, set <code className="font-mono">PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE</code>{" "}
          (or <code className="font-mono">PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN</code>) in the service environment and
          restart it. Use "Check connection" afterwards to confirm.
        </p>
      </Step>
      {sync ? (
        <Step title="What keeping in sync does">
          <p>
            Paperclip lists the vault on the chosen interval and links secrets it has not seen. It archives only secrets that
            sync created, and only after they are missing from two checks in a row. A failed or partial listing never
            archives anything. It never deletes secrets, in Paperclip or in Bitwarden, and never overwrites a name or key you
            changed.
          </p>
        </Step>
      ) : null}
    </div>
  );
}

export function BitwardenHealthHint({ message }: { message: string | null | undefined }) {
  const hint = bitwardenSetupHint(message);
  if (!hint) return null;
  return (
    <div className="text-xs text-muted-foreground" data-testid="bitwarden-health-hint">
      <p className="font-medium text-foreground">{hint.title}</p>
      <ul className="list-disc pl-5">
        {hint.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ul>
    </div>
  );
}
