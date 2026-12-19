export function neutralise(value: string): string;
export function formatIssue(report: Record<string, string>): { title: string; body: string; labels: string[] };
export function fromFirestore(fields: Record<string, Record<string, string>>): Record<string, string | number>;
export function main(env?: Record<string, string>): Promise<void>;
