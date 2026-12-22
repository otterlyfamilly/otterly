// Messages a buyer signs with their wallet to start or stop a GPU session.
// The website, SDK and server all build them the same way.
import { keccak256, stringToHex } from 'viem';

export const setupHash = (publicKey, image) => keccak256(stringToHex(`${publicKey || ''}|${image || ''}`));
export const startMessage = (id, chainId, hash) => `Otterly: start GPU session ${id}\nChain: ${chainId}\nSetup: ${hash}`;
export const stopMessage = (id, chainId) => `Otterly: stop GPU session ${id}\nChain: ${chainId}`;
