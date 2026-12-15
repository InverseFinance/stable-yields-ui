import { Metadata } from "next";
import { StableYieldsPageContent } from "@/components/StableYieldsPageContent";

export const metadata: Metadata = {
  title: "Fixed Yield - Lock In Stablecoin Yields with Pendle PTs | Stable Yields",
  description:
    "Compare the fixed yields of Pendle PTs on yield-bearing stablecoins: fixed APY until maturity, against the variable APY of the stablecoin.",
  alternates: {
    canonical: "https://www.stableyields.info/fixed-yield",
  },
};

export const revalidate = 300;

export default async function FixedYieldPage() {
  return <StableYieldsPageContent title="Stable Yields" tab="fixed-yield" />;
}
