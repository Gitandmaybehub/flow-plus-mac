// The agents' pay_with input (tools.mjs). It decides who gets billed, so it is strict: a key asked for by name that is
// not saved is refused before anything is spent. (The app's own "Pay with" switch only shows when both keys are saved,
// so it never has to refuse.)
// info: familyInfo() of the model, asked with that same pay_with: { name, route, maker, makerName }. route is the key
// the job would run on: "openrouter", the maker's id, or "test" for the free fake.
// Returns the reason to refuse, or "" when the job may run.
export function payProblem(info, payWith) {
  if (info.route === "test" || payWith === "auto") return "";
  if (payWith === "openrouter")
    return info.route === "openrouter" ? "" : `No OpenRouter key is saved, so ${info.name} cannot be paid with OpenRouter. Leave pay_with out to use the ${info.makerName} key.`;
  if (!info.maker) return `${info.name} only runs on the OpenRouter key: there is no maker key for it. Leave pay_with out.`;
  return info.route === info.maker ? "" : `No ${info.makerName} key is saved, so ${info.name} cannot be paid with the maker's key. Leave pay_with out to use the OpenRouter key.`;
}
