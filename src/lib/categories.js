"use strict";

/**
 * The categories a reviewer sees. `types` are the templates that belong to each;
 * the first one is used when a reviewer picks the category. Every type not
 * listed belongs to "Other document".
 */
const CATEGORIES = [
  { key: "bank_statement", label: "Bank statement", types: ["bank_statement"] },
  { key: "brokerage", label: "Brokerage / investment statement", types: ["brokerage_statement"] },
  { key: "tax_return", label: "Tax return (income verification)", types: ["tax_return", "tax_form_1099"] },
  { key: "pay_stub", label: "Pay stub / earnings statement", types: ["pay_stub"] },
  { key: "home_valuation", label: "Home valuation / appraisal", types: ["property_valuation"] },
  { key: "mortgage", label: "Mortgage / home loan statement", types: ["mortgage_statement"] },
  { key: "trust", label: "Trust document / asset schedule", types: ["trust_document"] },
  { key: "benefit_letter", label: "Benefit award letter (Social Security, pension)", types: ["benefit_letter", "pension_statement"] },
  { key: "ltc_policy", label: "Long-term care insurance policy", types: ["ltc_benefit_statement"] },
  { key: "medicaid_notice", label: "Medicaid notice", types: ["medicaid_notice"] },
  { key: "care_assessment", label: "Physician statement / care assessment", types: ["care_plan"] },
  { key: "power_of_attorney", label: "Power of attorney / guardianship", types: ["power_of_attorney"] },
  { key: "other", label: "Other document", types: ["unknown_financial"] },
];

const byKey = (key) => CATEGORIES.find((c) => c.key === key) || null;
const ofType = (type) => CATEGORIES.find((c) => c.types.includes(type)) || byKey("other");

module.exports = { CATEGORIES, byKey, ofType };
