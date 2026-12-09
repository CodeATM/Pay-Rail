import {
  createFlutterwaveAdapter,
  type FlutterwaveFetch,
} from "./adapters/flutterwave";
import { createPaystackAdapter, type PaystackFetch } from "./adapters/paystack";
import type { ProviderAdapter, ProviderDefinition, ProviderName } from "./types";

export interface ProviderRegistryOptions {
  /** Injected in tests; production uses the global fetch implementation. */
  paystackFetch?: PaystackFetch;
  flutterwaveFetch?: FlutterwaveFetch;
}

const SECRET_KEY_FIELDS = [
  {
    key: "secretKey" as const,
    label: "Secret key",
    required: true,
    description: "Provider secret API key; encrypted before storage.",
  },
];

const FLUTTERWAVE_CREDENTIAL_FIELDS = [
  ...SECRET_KEY_FIELDS,
  {
    key: "webhookSecret" as const,
    label: "Webhook secret hash",
    required: false,
    description: "Flutterwave webhook secret hash; encrypted before storage.",
  },
];

const DEFINITIONS: readonly ProviderDefinition[] = [
  {
    name: "paystack",
    label: "Paystack",
    status: "available",
    description: "Paystack credential connections and signed inbound webhook ingestion are supported.",
    credentialFields: [
      {
        key: "secretKey",
        label: "Secret key",
        required: true,
        description: "Paystack sk_test_ or sk_live_ secret key.",
      },
      {
        key: "webhookSecret",
        label: "Webhook secret",
        required: false,
        description: "Optional Paystack webhook signing secret.",
      },
    ],
    documentationUrl: "https://paystack.com/docs/api/",
    supportsConnectionValidation: true,
    supportsWebhooks: true,
  },
  {
    name: "flutterwave",
    label: "Flutterwave",
    status: "available",
    description: "Flutterwave credential connections and signed inbound webhook ingestion are supported.",
    credentialFields: FLUTTERWAVE_CREDENTIAL_FIELDS,
    documentationUrl: "https://developer.flutterwave.com/docs/authentication",
    supportsConnectionValidation: true,
    supportsWebhooks: true,
  },
  {
    name: "remita",
    label: "Remita",
    status: "registry_only",
    description: "Listed for roadmap visibility; connections are not enabled.",
    credentialFields: SECRET_KEY_FIELDS,
    supportsConnectionValidation: false,
    supportsWebhooks: false,
  },
  {
    name: "bachs",
    label: "BACHs",
    status: "registry_only",
    description: "Listed for roadmap visibility; connections are not enabled.",
    credentialFields: SECRET_KEY_FIELDS,
    supportsConnectionValidation: false,
    supportsWebhooks: false,
  },
];

export interface ProviderRegistry {
  list(): readonly ProviderDefinition[];
  get(name: ProviderName): ProviderDefinition | undefined;
  getAdapter(name: ProviderName): ProviderAdapter | undefined;
}

export function createProviderRegistry(options: ProviderRegistryOptions = {}): ProviderRegistry {
  const adapters = new Map<ProviderName, ProviderAdapter>([
    ["paystack", createPaystackAdapter(options.paystackFetch)],
    ["flutterwave", createFlutterwaveAdapter(options.flutterwaveFetch)],
  ]);

  return {
    list: () => DEFINITIONS,
    get: (name) => DEFINITIONS.find((definition) => definition.name === name),
    getAdapter: (name) => adapters.get(name),
  };
}

export const providerRegistry = createProviderRegistry();
