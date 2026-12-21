import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { SecretBindingPicker } from "@/components/SecretBindingPicker";
import { isSecretRefInput, secretIdFromInput, secretRefInput } from "./credentialInputs";

export function CredentialFieldInput({
  label,
  value,
  onChange,
  visible = false,
  placeholder,
  allowPick = true,
  disabled,
  className = "mt-2 h-11 font-mono",
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  visible?: boolean;
  placeholder?: string;
  allowPick?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const [picking, setPicking] = useState(isSecretRefInput(value));
  return (
    <div>
      {picking ? (
        <SecretBindingPicker
          className="mt-2"
          label={label}
          value={isSecretRefInput(value) ? { secretId: secretIdFromInput(value) } : null}
          onChange={(next) => onChange(next ? secretRefInput(next.secretId) : "")}
          allowVersionSelector={false}
          disabled={disabled}
        />
      ) : (
        <Input
          type={visible ? "text" : "password"}
          aria-label={label}
          autoComplete="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder ?? "••••••••••••••••"}
          disabled={disabled}
          className={className}
        />
      )}
      {allowPick ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="mt-1 h-auto p-0 text-xs"
          disabled={disabled}
          onClick={() => {
            onChange("");
            setPicking(!picking);
          }}
        >
          {picking ? "Type a value instead" : "Use an existing secret"}
        </Button>
      ) : null}
    </div>
  );
}
