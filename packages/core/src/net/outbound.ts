/**
 * The outbound address guard lives in `@syntra/connectors` (`net/outbound.ts`),
 * once. Core used to keep a copy that drifted from it in wording and in the
 * ranges it refused; these re-exports keep every core import path working.
 */
export {
  assertOutboundAllowedInDemo,
  assertOutboundUrl,
  classifyAddress,
  DemoOutboundRefusedError,
  outboundDemoMode,
  setOutboundDemoMode,
  fetchExternalDocument,
  type OutboundOptions,
} from '@syntra/connectors';
