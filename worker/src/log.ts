/**
 * One structured log line. Workers Logs indexes JSON fields, so these can be filtered and grouped
 * in the dashboard's query builder (for example `event = "resolve"`, grouped by `collection`).
 */
export function logEvent(event: string, fields: Record<string, string | number | boolean | undefined>): void {
	console.log(JSON.stringify({ event, ...fields }));
}
