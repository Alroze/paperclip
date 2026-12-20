import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import type {
  CompanySecret,
  CompanySecretProviderConfig,
  MoveSecretsToVaultResult,
  SecretProvider,
  SecretProviderDescriptor,
} from "@paperclipai/shared";
import { secretsApi } from "../../api/secrets";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "../../lib/utils";

const PAPERCLIP_VAULT = "__paperclip__";

interface MoveToVaultDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  secrets: CompanySecret[];
  initialSecretId: string | null;
  providerConfigs: CompanySecretProviderConfig[];
  providers: SecretProviderDescriptor[];
  onMoved: () => void;
}

interface Target {
  key: string;
  label: string;
  provider: SecretProvider;
  providerConfigId: string | null;
}

function isMovable(secret: CompanySecret) {
  return (
    secret.scope === "company" &&
    secret.status === "active" &&
    secret.managedMode === "paperclip_managed"
  );
}

export function MoveToVaultDialog({
  open,
  onOpenChange,
  companyId,
  secrets,
  initialSecretId,
  providerConfigs,
  providers,
  onMoved,
}: MoveToVaultDialogProps) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [targetKey, setTargetKey] = useState<string>("");
  const [deleteSource, setDeleteSource] = useState(false);
  const [result, setResult] = useState<MoveSecretsToVaultResult | null>(null);

  const movable = useMemo(() => secrets.filter(isMovable), [secrets]);

  useEffect(() => {
    if (!open) return;
    setSelected(new Set(initialSecretId ? [initialSecretId] : []));
    setTargetKey("");
    setDeleteSource(false);
    setResult(null);
  }, [open, initialSecretId]);

  const targets = useMemo<Target[]>(() => {
    const supportsManaged = (id: SecretProvider) =>
      providers.find((provider) => provider.id === id)?.supportsManagedValues !== false;
    const list: Target[] = [
      { key: PAPERCLIP_VAULT, label: "Paperclip vault (local encrypted)", provider: "local_encrypted", providerConfigId: null },
    ];
    for (const vault of providerConfigs) {
      if (vault.provider === "local_encrypted") continue;
      if (vault.status === "disabled" || vault.status === "coming_soon") continue;
      if (!supportsManaged(vault.provider)) continue;
      if (vault.provider === "bitwarden_secrets_manager") {
        const projectId = (vault.config as Record<string, unknown> | null)?.projectId;
        if (typeof projectId !== "string" || !projectId) continue;
      }
      list.push({ key: vault.id, label: vault.displayName, provider: vault.provider, providerConfigId: vault.id });
    }
    return list;
  }, [providerConfigs, providers]);

  const target = targets.find((entry) => entry.key === targetKey) ?? null;
  const selectedSecrets = movable.filter((secret) => selected.has(secret.id));
  const hasRemoteSource = selectedSecrets.some((secret) => secret.provider !== "local_encrypted");

  const mutation = useMutation({
    mutationFn: () =>
      secretsApi.moveToVault(companyId, {
        secretIds: selectedSecrets.map((secret) => secret.id),
        targetProvider: target!.provider,
        targetProviderConfigId: target!.providerConfigId,
        sourceCleanup: deleteSource ? "delete" : "keep",
      }),
    onSuccess: (data) => {
      setResult(data);
      onMoved();
    },
  });

  function toggle(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  const names = new Map(secrets.map((secret) => [secret.id, secret.name]));

  return (
    <Dialog open={open} onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Move to vault</DialogTitle>
          <DialogDescription>
            Moves the stored value to another vault. The secret keeps its name, key and every agent,
            project and connection that uses it. Version history is not carried over.
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3" data-testid="move-to-vault-result">
            <p className="text-sm">
              {result.movedCount} moved, {result.skippedCount} skipped, {result.failedCount} failed.
            </p>
            <ul className="max-h-64 space-y-1 overflow-y-auto text-sm">
              {result.results.map((row) => (
                <li key={row.secretId} className="rounded-md border border-border px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{names.get(row.secretId) ?? row.name}</span>
                    <span
                      className={cn(
                        "text-xs",
                        row.status === "moved" ? "text-emerald-600" : row.status === "failed" ? "text-destructive" : "text-muted-foreground",
                      )}
                    >
                      {row.status}
                    </span>
                  </div>
                  {row.reason || row.warning ? (
                    <p className="mt-1 text-xs text-muted-foreground">{row.reason ?? row.warning}</p>
                  ) : null}
                </li>
              ))}
            </ul>
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Secrets to move</Label>
              <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                {movable.length === 0 ? (
                  <p className="px-1 py-2 text-sm text-muted-foreground">
                    No secrets stored by Paperclip can be moved. Linked secrets stay in the vault that owns them.
                  </p>
                ) : (
                  movable.map((secret) => (
                    <label key={secret.id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-sm hover:bg-accent/50">
                      <Checkbox
                        checked={selected.has(secret.id)}
                        onCheckedChange={(checked) => toggle(secret.id, checked === true)}
                      />
                      <span className="truncate">{secret.name}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{secret.provider.replace(/_/g, " ")}</span>
                    </label>
                  ))
                )}
              </div>
            </div>

            <div className="space-y-2">
              <Label>Destination vault</Label>
              <Select value={targetKey} onValueChange={setTargetKey}>
                <SelectTrigger data-testid="move-target-select">
                  <SelectValue placeholder="Choose a vault" />
                </SelectTrigger>
                <SelectContent>
                  {targets.map((entry) => (
                    <SelectItem key={entry.key} value={entry.key}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Bitwarden vaults appear here once a project is set, because moved secrets are created inside it.
              </p>
            </div>

            {hasRemoteSource ? (
              <label className="flex items-start gap-2 text-sm">
                <Checkbox checked={deleteSource} onCheckedChange={(checked) => setDeleteSource(checked === true)} />
                <span>
                  Delete the old copy from the source vault after moving
                  <span className="block text-xs text-muted-foreground">
                    Off by default, so the old copy stays until you remove it yourself.
                  </span>
                </span>
              </label>
            ) : null}

            {mutation.isError ? (
              <p className="text-sm text-destructive">{describeError(mutation.error).body}</p>
            ) : null}

            <DialogFooter>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
                Cancel
              </Button>
              <Button
                onClick={() => mutation.mutate()}
                disabled={!target || selectedSecrets.length === 0 || mutation.isPending}
                data-testid="move-to-vault-submit"
              >
                {mutation.isPending ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                Move {selectedSecrets.length > 1 ? `${selectedSecrets.length} secrets` : "secret"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
