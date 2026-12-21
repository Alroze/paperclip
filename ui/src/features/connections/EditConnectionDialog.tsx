import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import {
  credentialConfigPath,
  getAvailableConnectionMethod,
  getConnectableAppDefinition,
  type ConnectionMethodDef,
  type ToolConnection,
} from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { JsonSchemaForm, getDefaultValues, validateJsonSchemaForm, type JsonSchemaNode } from "@/components/JsonSchemaForm";
import { useToast } from "@/context/ToastContext";
import { CredentialFieldInput } from "./CredentialFieldInput";
import { splitCredentialInputs } from "./credentialInputs";

export function editableConnectionMethod(connection: ToolConnection): ConnectionMethodDef | null {
  const slug = connection.config?.sourceTemplateKey;
  const methodKey = connection.config?.connectionMethodKey;
  if (typeof slug !== "string" || typeof methodKey !== "string") return null;
  if (connection.credentialSource === "vercel_connect" || connection.status === "archived") return null;
  const entry = getConnectableAppDefinition(slug);
  const method = entry ? getAvailableConnectionMethod(entry, methodKey) : null;
  if (!method) return null;
  const hasSettings = connection.transport === "plugin" && Boolean(method.settingsSchema);
  const hasCredentials = (method.credentialFields ?? []).length > 0;
  return hasSettings || hasCredentials ? method : null;
}

export function EditConnectionDialog({
  connection,
  open,
  onOpenChange,
}: {
  connection: ToolConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const method = editableConnectionMethod(connection);
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const schema = connection.transport === "plugin" && method?.settingsSchema
    ? (method.settingsSchema as JsonSchemaNode)
    : null;
  const [settings, setSettings] = useState<Record<string, unknown>>(() => ({
    ...(schema ? getDefaultValues(schema) : {}),
    ...(connection.transport === "plugin" && connection.config?.settings && typeof connection.config.settings === "object"
      ? (connection.config.settings as Record<string, unknown>)
      : {}),
  }));
  const [touched, setTouched] = useState(false);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const fields = useMemo(
    () => (method?.credentialFields ?? []).map((field) => ({ ...field, configPath: credentialConfigPath(field, method!) })),
    [method],
  );
  const errors = schema ? validateJsonSchemaForm(schema, settings) : {};
  const valid = Object.keys(errors).length === 0;
  const split = splitCredentialInputs(inputs);
  const changedSecrets = Object.keys(split.credentialValues).length + Object.keys(split.credentialSecretIds).length;

  const save = useMutation({
    mutationFn: () =>
      toolsApi.reconnectConnection(connection.id, split.credentialValues, {
        ...(Object.keys(split.credentialSecretIds).length > 0 ? { credentialSecretIds: split.credentialSecretIds } : {}),
        ...(schema ? { settings } : {}),
      }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["tools"] });
      const status = result.connection.healthStatus;
      const healthy = status === "ok" || status === "healthy" || status === "unknown";
      pushToast({
        title: healthy ? "Connection updated" : "Saved, but the check failed",
        body: healthy ? "The new settings are in use." : result.connection.healthMessage?.trim() || "The provider rejected the new settings.",
        tone: healthy ? "success" : "error",
      });
      onOpenChange(false);
    },
    onError: (error) => pushToast({ title: "Could not update the connection", body: describeError(error).body, tone: "error" }),
  });

  if (!method) return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Edit {connection.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-5">
          {schema ? (
            <JsonSchemaForm
              schema={schema}
              values={settings}
              onChange={(next) => {
                setTouched(true);
                setSettings(next);
              }}
              errors={touched ? errors : {}}
              disabled={save.isPending}
            />
          ) : null}
          {fields.map((field) => (
            <div key={field.configPath}>
              <label className="text-sm font-medium text-foreground">{field.label}</label>
              <CredentialFieldInput
                label={field.label}
                value={inputs[field.configPath] ?? ""}
                onChange={(next) => setInputs({ ...inputs, [field.configPath]: next })}
                visible={field.type === "text" && field.secret === false}
                placeholder="Leave empty to keep the current value"
                disabled={save.isPending}
                allowPick={connection.credentialPolicy !== "per_user"}
              />
              {field.helperMd ? <p className="mt-2 text-xs text-muted-foreground">{field.helperMd}</p> : null}
            </div>
          ))}
          {fields.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              Stored values are never shown. Fields you leave empty keep their current secret.
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="button" disabled={!valid || save.isPending || (!touched && changedSecrets === 0)} onClick={() => save.mutate()}>
            {save.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            {save.isPending ? "Checking…" : "Save and check"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
