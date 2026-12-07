import { providerBrandKey, providerLabel, providerLogoUrl } from "../lib/providers.ts";

interface ProviderLogoProps {
  provider: string;
  size?: "xs" | "sm" | "md";
  class?: string;
}

/**
 * Provider mark reusing the desktop's bundled vendor SVGs (`/providers/<key>.svg`),
 * falling back to a brand-tinted monogram when no artwork exists.
 */
export function ProviderLogo({ provider, size = "sm", class: className }: ProviderLogoProps) {
  const url = providerLogoUrl(provider);
  const sizeCls = `provider-logo-${size}`;
  const extra = className ? ` ${className}` : "";

  if (url) {
    return (
      <img
        src={url}
        alt=""
        aria-hidden="true"
        class={`provider-logo ${sizeCls}${extra}`}
        decoding="async"
      />
    );
  }

  const label = providerLabel(provider);
  const letter = (label.charAt(0) || "?").toUpperCase();
  return (
    <span
      class={`provider-monogram ${sizeCls}${extra}`}
      data-provider-brand={providerBrandKey(provider)}
      aria-hidden="true"
    >
      {letter}
    </span>
  );
}
