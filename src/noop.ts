export function isNoOpDiff(unifiedDiff: string): boolean {
  if (!unifiedDiff || !unifiedDiff.trim()) {
    return false;
  }

  const lines = unifiedDiff.split("\n");
  let hasPlusLines = false;
  let hasMinusLines = false;
  let nonTrivialPlus = 0;
  let nonTrivialMinus = 0;

  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }

    if (line.startsWith("+")) {
      hasPlusLines = true;
      const content = line.slice(1).trim();
      if (!isTrivialLine(content, true)) {
        nonTrivialPlus++;
      }
    } else if (line.startsWith("-")) {
      hasMinusLines = true;
      const content = line.slice(1).trim();
      if (!isTrivialLine(content, false)) {
        nonTrivialMinus++;
      }
    }
  }

  if (!hasPlusLines && !hasMinusLines) {
    return false;
  }

  return nonTrivialPlus === 0 && nonTrivialMinus === 0;
}

function isTrivialLine(content: string, isAdded: boolean): boolean {
  if (content === "") {
    return true;
  }
  if (
    content.startsWith("//") ||
    content.startsWith("/*") ||
    content.startsWith("*") ||
    content.startsWith("*/")
  ) {
    return true;
  }
  if (
    content === "{" ||
    content === "}" ||
    content === "};" ||
    content === "})" ||
    content === "});"
  ) {
    return true;
  }
  if (isAdded && /^(if|else if|else)\b.*\{$/.test(content)) {
    return true;
  }
  return false;
}
