/**
 * The interface fragments the v3 reads use, written from the v3 contracts in
 * ospex-org/ospex-contracts-v2 at e017cf330a2680afab82b65752611070d5c0bb25.
 * A test compares each with those contracts' compiled ABIs.
 */

import { keccak256, parseAbi, toBytes } from 'viem';

export const SIGNPOST_ABI = parseAbi([
  'function entryCount() view returns (uint256)',
  'function getEntry(uint256 id) view returns ((uint8 kind, address coin, address[] contracts, bytes32[] codeHashes, bytes20 commit, uint64 deployBlock, uint8 status, string reason))',
]);

/** The betting set's core. */
export const CORE_ABI = parseAbi([
  'function getModule(bytes32 moduleType) view returns (address moduleAddress)',
  'function i_games() view returns (address)',
  'function i_token() view returns (address)',
  'function s_finalized() view returns (bool)',
]);

export const MATCHING_ABI = parseAbi([
  'function s_version(address) view returns (uint128)',
  'function isCourier(address account, address courier) view returns (bool)',
  'function getFloor(address account, uint256 gameId, address scorer, int32 lineTicks) view returns (uint96)',
  'function i_timelock() view returns (address)',
  'event OrderMatched(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 gameId, uint256 marketId, address scorer, int32 lineTicks, uint8 makerPositionType, uint16 oddsTick, uint256 makerRisk, uint256 takerRisk, uint256 orderRiskAmount, uint256 nonce, uint256 expiry, uint256 orderMinFill)',
  'event OrderSkipped(bytes32 indexed orderHash, address indexed account, bytes32 indexed takingOrderHash, uint8 reason)',
  'event VersionChanged(address indexed account, uint128 previous, uint128 next, address sender)',
]);

export const POSITIONS_ABI = parseAbi([
  'function s_held(uint256, address) view returns (uint256)',
  'function getPosition(uint256 marketId, address user, uint8 side) view returns ((uint256 risk, uint256 profit, uint8 side, bool claimed) position)',
]);

export const MARKETS_ABI = parseAbi(['function getMarketId(uint256 gameId, address scorer, int32 lineTicks) view returns (uint256)']);

export const GAMES_ABI = parseAbi([
  'function getOpenGames(uint256 offset, uint256 count) view returns ((uint256 gameId, uint8 status, uint64 start, uint64 window, uint64 day7Clock, uint64 disputedAt, string league, uint64 date)[] rows, uint256 total)',
  'function getGameStatus(uint256 gameId) view returns (uint8)',
  'function getGameIdentity(uint256 gameId) view returns (string league, string homeTeam, string awayTeam, uint64 date, (uint8 seat, string id)[] hints)',
  'function getGameReporters(uint256 gameId) view returns (address[] reporters, uint8[] kinds)',
  'function getGameScores(uint256 gameId) view returns (uint32 homeScore, uint32 awayScore)',
  'error OspexGames__UnknownGame(uint256 gameId)',
]);

export const RELAY_ABI = parseAbi([
  'function i_matching() view returns (address)',
  'function i_timelock() view returns (address)',
  'function s_sender() view returns (address)',
]);

/** The coin: the standard token reads. */
export const COIN_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);

/** The core's module types: keccak256 of each name, as the core's constants give them. */
export const MODULE_TYPES = {
  markets: keccak256(toBytes('MARKET_MODULE')),
  positions: keccak256(toBytes('POSITION_MODULE')),
  matching: keccak256(toBytes('MATCHING_MODULE')),
  moneyline: keccak256(toBytes('MONEYLINE_SCORER_MODULE')),
  spread: keccak256(toBytes('SPREAD_SCORER_MODULE')),
  total: keccak256(toBytes('TOTAL_SCORER_MODULE')),
} as const;

/** The signpost's kinds and statuses, as its enums number them. */
export const ENTRY_KIND = { games: 0, betting: 1, both: 2 } as const;
export const ENTRY_STATUS = { building: 0, live: 1, retired: 2 } as const;

/** The games set's statuses, as its enum numbers them. */
export const GAME_STATUS = { none: 0, unverified: 1, verified: 2, disputed: 3, scored: 4, voided: 5, released: 6 } as const;
