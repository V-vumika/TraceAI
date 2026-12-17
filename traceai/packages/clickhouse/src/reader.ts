export type ClickHouseConnection = {
  endpoint: string;
  user: string;
  password: string;
  database?: string;
};

export function createClickHouseReader({
  endpoint,
  user,
  password,
  database = 'traceai',
}: ClickHouseConnection) {
  const url = new URL(endpoint);
  url.searchParams.set('database', database);
  url.searchParams.set('wait_end_of_query', '1');
  url.searchParams.set('max_execution_time', '5');
  url.searchParams.set('max_result_rows', '50000');
  url.searchParams.set('result_overflow_mode', 'throw');
  url.searchParams.set('output_format_json_quote_64bit_integers', '1');

  return async (
    query: string,
    parameters: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown[]> => {
    const target = new URL(url);
    for (const [name, value] of Object.entries(parameters)) {
      target.searchParams.set(`param_${name}`, value);
    }
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body: query,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('ClickHouse rejected the query.');
    }
    const result = (await response.text()).trim();
    return result ? result.split('\n').map((line) => JSON.parse(line) as unknown) : [];
  };
}
