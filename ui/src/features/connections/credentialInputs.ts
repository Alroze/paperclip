export const SECRET_REF_PREFIX = "secret-ref:";

export const isSecretRefInput = (value: string | undefined): boolean => Boolean(value?.startsWith(SECRET_REF_PREFIX));

export const secretRefInput = (secretId: string): string => `${SECRET_REF_PREFIX}${secretId}`;

export const secretIdFromInput = (value: string): string => value.slice(SECRET_REF_PREFIX.length);

export function splitCredentialInputs(inputs: Record<string, string>): {
  credentialValues: Record<string, string>;
  credentialSecretIds: Record<string, string>;
} {
  const credentialValues: Record<string, string> = {};
  const credentialSecretIds: Record<string, string> = {};
  for (const [configPath, raw] of Object.entries(inputs)) {
    if (isSecretRefInput(raw)) {
      const id = secretIdFromInput(raw);
      if (id) credentialSecretIds[configPath] = id;
    } else if (raw.trim().length > 0) {
      credentialValues[configPath] = raw;
    }
  }
  return { credentialValues, credentialSecretIds };
}
