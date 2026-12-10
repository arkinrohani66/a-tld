import {
  API_CONTRACT_VERSION,
  TLD_CONTRACTS_PACKAGE_NAME,
  TLD_CONTRACTS_VERSION,
} from '@tld/contracts';

export default function ContractsPage() {
  return (
    <main>
      <h1>Contracts</h1>
      <p>Values below are rendered at build time from the shared @tld/contracts workspace package.</p>
      <dl>
        <dt>Package</dt>
        <dd>{TLD_CONTRACTS_PACKAGE_NAME}</dd>
        <dt>Package version</dt>
        <dd>{TLD_CONTRACTS_VERSION}</dd>
        <dt>API contract version</dt>
        <dd>{API_CONTRACT_VERSION}</dd>
      </dl>
    </main>
  );
}
