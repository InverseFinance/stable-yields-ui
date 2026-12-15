import { createPublicClient, fallback, http } from 'viem';
import { mainnet } from 'viem/chains';

// Server-side Ethereum reads, concurrent calls are batched into multicalls
export const publicClient = createPublicClient({
  chain: mainnet,
  batch: { multicall: true },
  transport: fallback([
    ...(process.env.RPC_URL ? [http(process.env.RPC_URL)] : []),
    http(),
    http('https://ethereum-rpc.publicnode.com'),
  ]),
});

// Server-side reads at past blocks, from public endpoints that keep the historical state
export const archiveClient = createPublicClient({
  chain: mainnet,
  batch: { multicall: true },
  transport: fallback([
    ...(process.env.RPC_URL ? [http(process.env.RPC_URL)] : []),
    http('https://eth.drpc.org'),
    http('https://gateway.tenderly.co/public/mainnet'),
    http('https://1rpc.io/eth'),
  ]),
});
