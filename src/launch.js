/* Token creation with the Ammora SDK 0.3.9 atomic launch (config + pool + first buy in one transaction).
   The curve and fee policy below are simple defaults for a testnet launch. The SDK builds the config,
   validates it locally, and the SDK planner simulates the transaction on GIWA Sepolia before anything is sent. */
import {
  TAMM_GIWA_SEPOLIA_WETH, assertAmmoraV4Config, buildPortableAmmoraV4Config,
  createConfigAndPoolWithFirstBuy, giwaSepoliaAtomicLaunchDeployment, parseAmmoraV4LaunchCreatedReceipt,
} from "@ammora-protocol/sdk";
import { parseEther } from "viem";

export const TOKEN_DECIMALS = 6;                 // the SDK allows 6 to 9 decimals for launched tokens
export const START_FDV_ETH = 1n;                 // fully diluted value at the start of the curve, in ETH
export const GRADUATION_FDV_ETH = 4n;            // value at which the curve is full and the pool opens (price x4)
export const SUPPLY_MIN = 1_000n, SUPPLY_MAX = 1_000_000_000_000n;
export const LAUNCH_FACTORY = giwaSepoliaAtomicLaunchDeployment.contracts.launchFactory;
const Q = 10n ** 18n, NO_VESTING = { allocationBps: 0, bpsPerPeriod: 0, numberOfPeriods: 0, periodFrequency: 0, cliffDuration: 0 };

/* Price x4 means that 2/3 of the supply is sold on the curve and 1/3 is left for the pool that opens at graduation. */
export function buildLaunchConfig({ creator, supplyTokens }) {
  const total = BigInt(supplyTokens) * 10n ** BigInt(TOKEN_DECIMALS), sale = (total * 2n) / 3n, rest = total - sale;
  const input = (quoteBudgetRaw) => ({
    baseDecimals: TOKEN_DECIMALS, quoteDecimals: 18, totalSupplyRaw: total, saleAllocationRaw: sale, lockedBaseRaw: 0n,
    start: { fdv: { numerator: START_FDV_ETH, denominator: 1n } }, graduation: { fdv: { numerator: GRADUATION_FDV_ETH, denominator: 1n } },
    migrationQuoteThreshold: { kind: "derive" }, migrationQuoteFeeBps: 0n,
    migration: { kind: "compounding", baseBudgetRaw: rest, quoteBudgetRaw, maxQuoteSurplusToProtocolRaw: quoteBudgetRaw },
    rounding: { sqrtPrice: "floor", liquidity: "floor", requiredAmounts: "ceil", quoteThreshold: "ceil", maxPriceErrorBps: 100n, maxSaleDustRaw: total },
  });
  const policy = {
    quoteToken: TAMM_GIWA_SEPOLIA_WETH, partnerRecipient: creator, poolCreationFee: 0n,
    cliffFeeBps: 100, creatorShareOfNonProtocolBps: 10000, feeNumberOfPeriods: 0, feePeriodFrequency: 0, feeReductionFactorBps: 0, feeSchedulerMode: 0,
    rateLimiterEnabled: false, rateLimiterFeeIncrementBps: 0, rateLimiterDuration: 0, rateLimiterReferenceAmount: 0n,
    dynamicFeeEnabled: false, maxVolatilityAccumulator: 0, variableFeeControl: 0, dynamicFeeBinStepBps: 0, dynamicFeeFilterPeriod: 0,
    dynamicFeeDecayPeriod: 0, dynamicFeeReductionFactorBps: 0, dynamicFeeBinStepQ64: 0n,
    collectFeeMode: 0, enableFirstSwapWithMinFee: false, leftoverReceiver: creator, creatorMigrationFeeShareBps: 0,
    postMigrationFeeBps: 100, postMigrationCompoundingFeeBps: 100, postMigrationCollectFeeMode: 0,
    liquidityDistribution: { partner: creator, partnerUnlockedBps: 9000, partnerPermanentLockedBps: 1000, creatorPermanentLockedBps: 0, partnerVesting: NO_VESTING, creatorVesting: NO_VESTING },
    lockedBaseVesting: { cliffUnlockAmount: 0n, amountPerPeriod: 0n, numberOfPeriods: 0, frequency: 0n, cliffDuration: 0n },
    postMigrationFeeNumberOfPeriods: 0, postMigrationFeePeriodFrequency: 0, postMigrationFeeReductionFactorBps: 0, postMigrationFeeSchedulerMode: 0,
    activationDelay: 0, activationType: 0,
  };
  // the builder rejects a quote budget that is larger than the quote the curve really collects, so find the largest one it accepts
  let lo = 0n, hi = 10n ** 24n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    try { buildPortableAmmoraV4Config(input(mid), policy); lo = mid; }
    catch (e) { if (/exceeds quote remaining/.test(e.message)) hi = mid - 1n; else lo = mid; }
  }
  const built = buildPortableAmmoraV4Config(input(lo), policy);
  assertAmmoraV4Config(built.config, built.segments);
  return { config: built.config, segments: built.segments, totalSupplyRaw: total, quoteBudgetRaw: lo };
}

export const FIRST_BUY_MAX_ETH = 1;              // the curve collects about 1.33 ETH in total
export const WETH_ADDRESS = TAMM_GIWA_SEPOLIA_WETH;
export const WETH_ABI = [{ type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] }];

export function parseLaunchForm({ name, symbol, supply, firstBuy }) {
  const n = String(name ?? "").trim(), s = String(symbol ?? "").trim();
  if (n.length < 1 || n.length > 32) throw new Error("Token name must be 1 to 32 characters.");
  if (!/^[A-Za-z0-9]{2,10}$/.test(s)) throw new Error("Symbol must be 2 to 10 letters or digits.");
  const sup = String(supply ?? "").trim().replace(/[,\s_]/g, "");
  if (!/^\d+$/.test(sup)) throw new Error("Total supply must be a whole number, for example 1000000.");
  const supplyTokens = BigInt(sup);
  if (supplyTokens < SUPPLY_MIN || supplyTokens > SUPPLY_MAX) throw new Error(`Total supply must be between ${SUPPLY_MIN.toLocaleString("en-US")} and ${SUPPLY_MAX.toLocaleString("en-US")}.`);
  const fb = String(firstBuy ?? "").trim().replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(fb) || Number(fb) <= 0) throw new Error("First buy must be an ETH amount greater than 0, for example 0.01.");
  if (Number(fb) > FIRST_BUY_MAX_ETH) throw new Error(`First buy can be at most ${FIRST_BUY_MAX_ETH} ETH on this curve.`);
  return { name: n, symbol: s.toUpperCase(), supplyTokens, firstBuyWei: parseEther(fb) };
}

/* Asks the SDK planner for the launch transaction. The planner reads the chain and simulates the call first:
   it returns { status: "APPROVAL_REQUIRED" | "READY", transaction, ... } or throws with the real reason. */
export async function planLaunch(client, { creator, name, symbol, supplyTokens, firstBuyWei }) {
  const { config, segments } = buildLaunchConfig({ creator, supplyTokens });
  const [blockNumber, fees] = await Promise.all([client.getBlockNumber(), client.estimateFeesPerGas()]);
  const maxFee = fees.maxFeePerGas ?? fees.gasPrice ?? 1_000_000_000n;
  return createConfigAndPoolWithFirstBuy(client, {
    account: creator, config, segments,
    launch: { name, symbol, metadataURI: "", creatorMetadataURI: "", tokenDecimals: TOKEN_DECIMALS },
    firstBuys: [{ includedQuoteAmountRaw: firstBuyWei, minimumBaseAmountOutRaw: 1n, allowPartialFill: false, recipient: creator }],
    deadline: BigInt(Math.floor(Date.now() / 1000) + 1200), gas: { maxFeePerGasNativeRaw: maxFee, safetyMarginBps: 2000n }, blockNumber,
  });
}

/* The new token and curve addresses come from the launch receipt. */
export const tokenFromReceipt = (receipt) => parseAmmoraV4LaunchCreatedReceipt(receipt, LAUNCH_FACTORY);
