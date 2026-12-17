export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Reads an own string-valued property without invoking accessors. */
export function stringProperty(value: object, key: string): string | undefined {
	const field = Object.getOwnPropertyDescriptor(value, key)?.value;
	return typeof field === "string" ? field : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

/**
 * Message text of a thrown value: `Error.message` for errors, `String(value)` otherwise.
 * `String()` can itself throw (a null-prototype object, a throwing `toString`); that error propagates.
 */
export function errorMessage(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

/**
 * A thrown value as an `Error`. Never throws itself: a value `String()` rejects (a null-prototype object,
 * a throwing `toString`) becomes a generic error, so a catch block converting it cannot mask the original.
 */
export function toError(value: unknown): Error {
	if (value instanceof Error) return value;
	try {
		return new Error(String(value));
	} catch {
		return new Error("Non-error value thrown");
	}
}

/**
 * True for a string with at least one character. Whitespace-only text counts as
 * content — a value that merely has to be non-blank at the wire boundary is
 * still the caller's judgement to make.
 */
export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** True for a non-empty array whose every element is a non-empty string. */
export function isNonEmptyStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

/** True for an integer greater than zero; `NaN`, `Infinity` and fractions are not. */
export function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}
