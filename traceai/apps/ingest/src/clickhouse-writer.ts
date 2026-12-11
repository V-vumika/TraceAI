export function createClickHouseInserter({
  endpoint,
  user,
  password,
  database = 'traceai',
}: {
  endpoint: string;
  user: string;
  password: string;
  database?: string;
}) {
  const url = new URL(endpoint);
  url.searchParams.set('database', database);
  url.searchParams.set('query', 'INSERT INTO spans FORMAT JSONEachRow');
  url.searchParams.set('async_insert', '0');
  url.searchParams.set('wait_end_of_query', '1');

  return async (body: string) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-ndjson',
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const result = await response.text();
    if (!response.ok || result.trim()) {
      throw new Error('ClickHouse rejected the trace insert.');
    }
  };
}
