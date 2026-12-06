/** Bytes received so far by each running download, by episode id. Read by the status page. */
export const downloads = new Map<number, { bytes: number; total: number | null }>();
