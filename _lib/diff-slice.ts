/**
 * Extract the section of a unified diff that pertains to a single file.
 *
 * The PR's `rawDiff` is one large unified-diff blob spanning every changed
 * file. Lenses and scout only want the slice for one path at a time.
 */
export function extractFileDiff(rawDiff: string, path: string): string {
	const lines = rawDiff.split("\n");
	const out: string[] = [];
	let capturing = false;
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (capturing) break;
			capturing = headerMatchesPath(line, path);
			if (capturing) out.push(line);
			continue;
		}
		if (capturing) out.push(line);
	}
	return out.join("\n");
}

function headerMatchesPath(header: string, path: string): boolean {
	return header.includes(` a/${path} `) || header.endsWith(` b/${path}`) || header.includes(` b/${path} `);
}
