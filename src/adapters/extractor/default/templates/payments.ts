// What: reads proofs of payment from Spectra's samples: a Saudi bank's transfer statement (Arabic labels) and its English summary, and an HSBC payment advice.
// Who calls it: templates/index.ts, through the default extractor (story 4).
// To extend: another bank's slip gets its own template. Labels are matched after Unicode NFKC normalisation (see plain() in helpers.ts).
import { allText, findLine, type Found, found, type LayoutTemplate, matchItem, splitCurrency, valueAfter, valueLeftOf, valueOnNextLine } from "./helpers";

/** "1234567890 - EXAMPLE TRADING CO" -> the account holder's name, without the account number. */
function withoutAccountNumber(value: Found | null): Found | null {
  return value ? { ...value, value: value.value.replace(/^\d+\s*-\s*/, "") } : null;
}

/** "EXAMPLE COMPUTERS LIMITED," -> without the trailing comma the letter puts after the name. */
function withoutTrailingComma(value: Found | null): Found | null {
  return value ? { ...value, value: value.value.replace(/,\s*$/, "") } : null;
}

/**
 * The bank's account statement for one outgoing transfer. Labels are Arabic and printed right of their values:
 * الحساب = account, اسم المستفيد = beneficiary name, المبلغ بعملة المستفيد = amount in the beneficiary's currency,
 * العملة = currency, التاريخ = date, الرقم المرجعي للعميل = customer's reference, الرقم المرجعي للدفع = payment reference.
 */
export const arabicTransferStatement: LayoutTemplate = {
  name: "bank transfer statement (Arabic labels)",
  type: "proof_of_payment",
  matches: (text) => /كشف الحساب/.test(allText(text)) && /المبلغ بعملة المستفيد/.test(allText(text)),
  read(text) {
    return {
      header: {
        payerName: withoutAccountNumber(valueLeftOf(text, /^الحساب\s*:?$/)),
        beneficiaryName: valueLeftOf(text, /^اسم المستفيد$/),
        amount: valueLeftOf(text, /^المبلغ بعملة المستفيد$/),
        currency: valueLeftOf(text, /^العملة$/),
        // "التاريخ :" is the Gregorian date; "التاريخ الهجري :" (the Hijri date) is a different label and is not matched.
        paymentDate: valueLeftOf(text, /^التاريخ\s*:$/),
        reference: valueLeftOf(text, /^الرقم المرجعي للعميل$/),
        bankReference: valueLeftOf(text, /^الرقم المرجعي للدفع$/),
      },
      rows: [],
    };
  },
};

/** The English summary page of the same transfer. It states no currency, so that stays empty for a person to fill in. */
export const transferSummary: LayoutTemplate = {
  name: "bank transfer summary (English and Arabic)",
  type: "proof_of_payment",
  matches: (text) => /Summary/.test(allText(text)) && /Beneficiary Amount/.test(allText(text)),
  read(text) {
    // The beneficiary is printed in two pieces ("SPECTRA" and "INNOVATIONS PTE LTD") on the line after "Time & Date".
    const timeLine = findLine(text, /^Time & Date$/);
    const beneficiaryLine = timeLine ? text.lines[timeLine.lineIndex + 1] : undefined;
    const beneficiary =
      beneficiaryLine && beneficiaryLine.items.length >= 2
        ? found(beneficiaryLine.items[0], `${beneficiaryLine.items[0].text} ${beneficiaryLine.items[1].text}`)
        : null;
    return {
      header: {
        payerName: valueAfter(text, /^From$/),
        beneficiaryName: beneficiary,
        amount: valueOnNextLine(text, /^Beneficiary Amount$/),
        currency: null,
        paymentDate: valueOnNextLine(text, /^TransactionDate$/),
        reference: valueOnNextLine(text, /^Customers$/),
        bankReference: null,
      },
      rows: [],
    };
  },
};

/** HSBC's advice that a documentary credit (letter of credit) was paid. The amount is what was credited after bank charges. */
export const hsbcDocumentaryCreditAdvice: LayoutTemplate = {
  name: "HSBC export documentary credit payment advice",
  type: "proof_of_payment",
  matches: (text) => /Export DC Document Payment Advice/.test(allText(text)),
  read(text) {
    const received = splitCurrency(valueAfter(text, /^Proceed Received:/));
    const date = matchItem(text, /^[A-Z][a-z]+ \d{1,2}, \d{4}$/);
    const dateLine = date ? findLine(text, new RegExp(`^${date.value}$`)) : null;
    return {
      header: {
        payerName: withoutTrailingComma(valueAfter(text, /^Applicant:/)),
        beneficiaryName: dateLine ? found(text.lines[dateLine.lineIndex + 1]?.items[0]) : null,
        amount: received.amount,
        currency: received.currency,
        paymentDate: date,
        reference: valueAfter(text, /^Your Reference No\.:/),
        bankReference: valueAfter(text, /^Our Reference No\.:/),
      },
      rows: [],
    };
  },
};
