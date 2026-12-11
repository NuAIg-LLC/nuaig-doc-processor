"use strict";

/** The ten qualification fields, the proof each one accepts, and the shared dials. */

const FIELDS = [
  { key: "monthlyIncome", label: "Monthly income", type: "money", profile: "monthlyIncomeCents", proof: "Salary slips, Social Security / VA letter, pension statement, 1099, bank statement" },
  { key: "liquidAssets", label: "Liquid assets", type: "money", profile: "liquidAssetsCents", proof: "Bank, credit union or brokerage statements" },
  { key: "monthlyLtcBenefit", label: "Monthly LTC benefit", type: "money", profile: "monthlyLtcBenefitCents", proof: "LTC claim approval or benefit payment statement" },
  { key: "ltcMonthsRemaining", label: "LTC months remaining", type: "months", profile: "ltcBenefitRemainingMonths", proof: "LTC policy plus latest claim statement" },
  { key: "homeEquity", label: "Home equity", type: "money", profile: "homeEquityCents", proof: "Home valuation plus mortgage statement" },
  { key: "responsibleParty", label: "Responsible-party / mo", type: "money", profile: "responsiblePartyMonthlyContributionCents", proof: "Signed commitment letter" },
  { key: "recentTransfers", label: "Recent transfers (Medicaid look-back)", type: "money", profile: "recentTransfersCents", proof: "Bank statements covering the look-back period, gift or trust records" },
  { key: "monthsSinceLargestTransfer", label: "Months since largest transfer", type: "months", profile: "monthsSinceLargestTransfer", proof: "Same as recent transfers" },
  { key: "plannedLengthOfStay", label: "Planned length of stay (months)", type: "months", profile: "plannedLengthOfStayMonths", proof: "Care plan, admission agreement or staff entry" },
  { key: "medicaidStatus", label: "Medicaid status", type: "status", profile: "medicaidStatus", proof: "State approval, pending or spend-down notice" },
];

const MEDICAID_STATUSES = ["none", "pending", "enrolled", "spend_down"];

/** Defaults for questions the business has not yet settled. All are per-case settings. */
const DEFAULT_SETTINGS = {
  incomeBasis: "gross", // gross | net
  retirementTaxRate: 0, // 0 = a retirement account counts at its balance; set e.g. 0.22 to take income tax off
  maxStatementAgeDays: 90,
  lookbackMonths: 60,
  noMortgageConfirmed: false, // staff confirms the home carries no loans
};

module.exports = { FIELDS, MEDICAID_STATUSES, DEFAULT_SETTINGS };
