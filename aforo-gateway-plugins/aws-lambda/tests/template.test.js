'use strict';
/**
 * template.yaml checks for G336 (failure queue and its alarm), G337 (key in
 * Secrets Manager), G338 (reserved concurrency, batch size) and G339
 * (subscription filter, arm64, log retention). cfn-lint validates the
 * template's shape; these tests pin the decisions. No YAML library (no npm
 * packages), so the checks read the text.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const T = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');

let passed = 0;
let failed = 0;
function assert(condition, msg) {
    if (condition) { passed++; console.log('  PASS: ' + msg); } else { failed++; console.error('  FAIL: ' + msg); }
}

/** The indented block under a top-level `<name>:` key inside a section. */
function block(name, indent = 2) {
    const lines = T.split('\n');
    const start = lines.findIndex((l) => l === `${' '.repeat(indent)}${name}:`);
    if (start < 0) return '';
    const out = [];
    for (let i = start + 1; i < lines.length; i++) {
        const l = lines[i];
        if (l.trim() && (l.length - l.trimStart().length) <= indent) break;
        out.push(l);
    }
    return out.join('\n');
}
function paramDefault(name) {
    const m = block(name).match(/^\s+Default:\s*(.*)$/m);
    if (!m) return undefined;
    const v = m[1].trim();
    return v.startsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v;
}
const FUNCTIONS = ['AforoMeteringFunction', 'AforoMeteringProxyFunction', 'AforoKeyAuthorizerFunction'];

console.log('\nG336: undeliverable batches go to the failure queue, and an alarm says so');
const eventInvoke = block('EventInvokeConfig', 6);
assert(/MaximumRetryAttempts: 2/.test(eventInvoke) && /MaximumEventAgeInSeconds: 21600/.test(eventInvoke),
    'async retries: 2, up to 6 hours');
assert(/OnFailure:\s*\n\s+Type: SQS\s*\n\s+Destination: !GetAtt AforoMeteringFailureQueue\.Arn/.test(eventInvoke),
    'OnFailure destination is the failure queue');
const queue = block('AforoMeteringFailureQueue');
assert(/Type: AWS::SQS::Queue/.test(queue) && /MessageRetentionPeriod: 1209600/.test(queue), 'failure queue keeps messages 14 days');
const alarm = block('AforoMeteringFailureAlarm');
assert(/Type: AWS::CloudWatch::Alarm/.test(alarm), 'failure-queue alarm exists');
assert(/Namespace: AWS\/SQS/.test(alarm) && /MetricName: ApproximateNumberOfMessagesVisible/.test(alarm),
    'alarm watches ApproximateNumberOfMessagesVisible');
assert(/- Name: QueueName\s*\n\s+Value: !GetAtt AforoMeteringFailureQueue\.QueueName/.test(alarm), 'alarm is on the failure queue');
assert(/Threshold: 0\b/.test(alarm) && /ComparisonOperator: GreaterThanThreshold/.test(alarm) && /Statistic: Maximum/.test(alarm),
    'alarm fires on more than 0 messages (Maximum)');
assert(/TreatMissingData: notBreaching/.test(alarm), 'an idle queue (no data points) is not an alarm');
assert(/AlarmActions: !If \[HasFailureAlarmTopic, \[!Ref FailureAlarmTopicArn\], !Ref AWS::NoValue\]/.test(alarm),
    'alarm notifies FailureAlarmTopicArn when given');
assert(paramDefault('FailureAlarmTopicArn') === '', 'FailureAlarmTopicArn is optional');
{
    const m = block('FailureAlarmTopicArn').match(/AllowedPattern: '([^']+)'/);
    const re = new RegExp(m[1]);
    assert(re.test('') && re.test('arn:aws:sns:eu-west-1:123456789012:aforo-alerts'), 'FailureAlarmTopicArn accepts empty or a topic ARN');
    assert(!re.test('aforo-alerts') && !re.test('arn:aws:sqs:eu-west-1:123456789012:q'), 'FailureAlarmTopicArn refuses a name or another ARN');
}
assert(/Value: !Ref AforoMeteringFailureAlarm/.test(block('FailureAlarmName')), 'stack outputs the alarm name');

console.log('\nG337: the Aforo key comes from Secrets Manager');
const metering = block('AforoMeteringFunction');
const authorizer = block('AforoKeyAuthorizerFunction');
assert(!/^\s+AFORO_API_KEY:/m.test(T), 'no AFORO_API_KEY environment variable in the template');
assert(!/^\s+AFORO_TENANT_KEY:/m.test(T), 'no AFORO_TENANT_KEY environment variable in the template');
assert(/AFORO_API_KEY_SECRET_ARN: !Ref AforoApiKeySecretArn/.test(metering), 'metering function gets the secret ARN');
assert(/AFORO_TENANT_KEY_SECRET_ARN: !Ref AforoTenantKeySecretArn/.test(authorizer), 'authorizer gets the tenant-key secret ARN');
assert(/AWSSecretsManagerGetSecretValuePolicy:\s*\n\s+SecretArn: !Ref AforoApiKeySecretArn/.test(metering),
    'metering function may read exactly that secret');
assert(/AWSSecretsManagerGetSecretValuePolicy:\s*\n\s+SecretArn: !Ref AforoTenantKeySecretArn/.test(authorizer),
    'authorizer may read exactly its secret');
assert(!/secretsmanager:\*|Resource: '\*'/.test(T), 'no wildcard secret access');
assert(paramDefault('AforoApiKeySecretArn') === undefined, 'AforoApiKeySecretArn has no default (required)');
assert(/AllowedPattern: .*secretsmanager/.test(block('AforoApiKeySecretArn')), 'AforoApiKeySecretArn must be a secret ARN');
for (const name of ['AforoApiKeySecretArn', 'AforoTenantKeySecretArn']) {
    const m = block(name).match(/AllowedPattern: '([^']+)'/);
    assert(m, name + ' has an AllowedPattern');
    const re = new RegExp(m[1]);
    assert(re.test('arn:aws:secretsmanager:eu-west-1:123456789012:secret:aforo/metering/api-key-AbCdEf'),
        name + ' accepts a full ARN (with the six-character suffix)');
    assert(!re.test('arn:aws:secretsmanager:eu-west-1:123456789012:secret:aforo/metering/api-key'),
        name + ' refuses a partial ARN (the IAM grant would match nothing)');
}
const rules = T.slice(T.indexOf('\nRules:'), T.indexOf('\nConditions:'));
assert(/!Equals \[!Ref AforoApiKey, ''\]/.test(rules), 'a rule refuses a plaintext AforoApiKey');
assert(/!Equals \[!Ref AforoTenantKey, ''\]/.test(rules), 'a rule refuses a plaintext AforoTenantKey');
assert(/AssertDescription: .*AforoApiKeySecretArn/s.test(rules), 'the refusal says what to use instead');
assert(/kms:Decrypt/.test(T) && /kms:ViaService/.test(T), 'optional customer-managed KMS key, limited to Secrets Manager');

console.log('\nG338: reserved concurrency and batch size');
assert(/ReservedConcurrentExecutions: !If \[HasReservedConcurrency, !Ref ReservedConcurrency, !Ref AWS::NoValue\]/.test(metering),
    'metering function reserves concurrency');
assert(paramDefault('ReservedConcurrency') === '10', 'ReservedConcurrency defaults to 10');
assert(/FLUSH_COUNT: !Ref FlushCount/.test(metering), 'FLUSH_COUNT comes from a parameter');
assert(paramDefault('FlushCount') === '500', 'FlushCount defaults to 500');
assert(/MaxValue: 1000/.test(block('FlushCount')), 'FlushCount capped at the ingestor limit (1000)');
assert(!/ReservedConcurrentExecutions/.test(block('AforoMeteringProxyFunction')) &&
    !/ReservedConcurrentExecutions/.test(authorizer), 'request-path functions are not capped');

console.log('\nG339: architecture and log retention');
const globals = T.slice(T.indexOf('\nGlobals:'), T.indexOf('\nParameters:'));
assert(/Architectures:\s*\n\s+- arm64/.test(globals), 'every function runs on arm64 (Globals)');
for (const fn of FUNCTIONS) {
    assert(!/x86_64/.test(block(fn)), `${fn} does not override to x86_64`);
}
const meteringLogs = block('AforoMeteringLogGroup');
assert(/Type: AWS::Logs::LogGroup/.test(meteringLogs) && /RetentionInDays: !Ref LogRetentionDays/.test(meteringLogs),
    'metering function log group has retention');
assert(/LoggingConfig:\s*\n\s+LogGroup: !Ref AforoMeteringLogGroup/.test(metering), 'metering function logs to it');
assert(/LoggingConfig:\s*\n\s+LogGroup: !Ref AforoKeyAuthorizerLogGroup/.test(authorizer), 'authorizer logs to a retained group');
assert(/RetentionInDays: !Ref LogRetentionDays/.test(block('AforoMeteringProxyLogGroup')), 'proxy log group uses the same retention');
assert(paramDefault('LogRetentionDays') === '14', 'LogRetentionDays defaults to 14');

console.log('\nG339: the access-log subscription filter forwards only metering records');
const filterPattern = paramDefault('AccessLogFilterPattern');
assert(filterPattern && filterPattern !== '', `filter is not empty (${filterPattern})`);
assert(/FilterPattern: !Ref AccessLogFilterPattern/.test(block('AforoMeteringSubscriptionFilter')),
    'the access-log filter uses the parameter');

/**
 * CloudWatch Logs term matching for one quoted term ("a") or an OR pattern of
 * quoted terms (?"a" ?"b"): an event matches when it contains a term,
 * case-sensitive. Other pattern shapes are refused so the test cannot pass on
 * a pattern it does not understand.
 */
function matches(pattern, message) {
    const single = pattern.match(/^"([^"]+)"$/);
    if (single) return message.includes(single[1]);
    const terms = [...pattern.matchAll(/\?"([^"]+)"/g)].map((m) => m[1]);
    if (terms.length === 0 || pattern.replace(/\?"[^"]+"/g, '').trim() !== '') {
        throw new Error(`unsupported pattern shape: ${pattern}`);
    }
    return terms.some((t) => message.includes(t));
}

process.env.AFORO_API_KEY = 'k';
process.env.MCP_ENABLED = 'true';
const { parseAccessLog, buildUsageEvent } = require('../index');
const billable = (message) => {
    const parsed = parseAccessLog(message);
    if (!parsed) return false;
    const r = buildUsageEvent(parsed, { id: 'e', timestamp: 1767225600000, message });
    return !r.skip && r.events && r.events.length > 0;
};

const proxyRecord = { aforoUsage: 1, requestId: 'p1', httpMethod: 'POST', path: '/mcp', status: 200,
    customerId: 'cust_1', agentId: 'agent_1', mcp: [{ toolName: 'search' }] };
const samples = [
    JSON.stringify({ requestId: 'a', httpMethod: 'GET', resourcePath: '/v1/a', status: '200', customerId: 'cust_1' }),
    JSON.stringify({ requestId: 'b', httpMethod: 'GET', resourcePath: '/v1/a', status: '200', caller: 'AROAEXAMPLE:alice' }),
    JSON.stringify({ requestId: 'c', httpMethod: 'GET', resourcePath: '/v1/a', status: '200', 'authorizer.customerId': 'cust_2' }),
    JSON.stringify(proxyRecord),
    `2026-10-27T10:00:00.000Z\tabc-123\tINFO\t${JSON.stringify(proxyRecord)}`,
    JSON.stringify({ time: 'x', level: 'INFO', message: JSON.stringify(proxyRecord) }),
    JSON.stringify({ time: 'x', level: 'INFO', message: proxyRecord }),
    // Not billable: no identity, CLF, a Lambda platform line.
    JSON.stringify({ requestId: 'd', httpMethod: 'GET', resourcePath: '/v1/a', status: '200' }),
    '10.0.0.1 - - [01/Jan/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 12',
    'START RequestId: 123 Version: $LATEST',
];
let billableCount = 0;
for (const line of samples) {
    if (billable(line)) {
        billableCount++;
        assert(matches(filterPattern, line), `billable line reaches the function: ${line.slice(0, 70)}`);
    }
}
assert(billableCount >= 6, `fixture covers every accepted format (${billableCount} billable)`);
assert(!matches(filterPattern, 'START RequestId: 123 Version: $LATEST'), 'Lambda platform lines are filtered out');
assert(!matches(filterPattern, samples[8]), 'CLF lines (never billable) are filtered out');
assert(matches(block('AforoMeteringProxySubscriptionFilter').match(/FilterPattern: '(.*)'/)[1], samples[4]),
    'proxy filter still matches a prefixed proxy record');
void zlib;

console.log('\nG341 (2.7.0): the authorizer is safe by default');
const apigwAuthorizer = block('AforoKeyAuthorizerApiGatewayAuthorizer');
assert(/Type: AWS::ApiGateway::Authorizer/.test(apigwAuthorizer), 'the stack can create the API Gateway authorizer');
assert(/Condition: CreateApiGatewayAuthorizer/.test(apigwAuthorizer), 'only with DeployKeyAuthorizer and AuthorizerRestApiId');
assert(/CreateApiGatewayAuthorizer: !And \[!Condition DeployAuthorizer, !Condition HasAuthorizerRestApi\]/.test(T),
    'CreateApiGatewayAuthorizer needs both');
assert(/AuthorizerResultTtlInSeconds: !Ref AuthorizerResultTtlSeconds/.test(apigwAuthorizer), 'result TTL comes from the parameter');
assert(paramDefault('AuthorizerResultTtlSeconds') === '60', 'result TTL defaults to 60 s');
assert(/MaxValue: 60\b/.test(block('AuthorizerResultTtlSeconds')), 'result TTL cannot exceed 60 s (was 840 s recommended)');
assert(/MinValue: 0\b/.test(block('AuthorizerResultTtlSeconds')), 'result TTL may be 0');
assert(/Type: REQUEST/.test(apigwAuthorizer), 'REQUEST authorizer (the cache key can include the route)');
assert(/IdentitySource: method\.request\.header\.Authorization,context\.httpMethod,context\.path/.test(apigwAuthorizer),
    'cached per token, method and path, matching the per-method Allow');
assert(/AuthorizerUri: !Sub arn:\$\{AWS::Partition\}:apigateway:\$\{AWS::Region\}:lambda:path\/2015-03-31\/functions\/\$\{AforoKeyAuthorizerFunction\.Arn\}\/invocations/.test(apigwAuthorizer),
    'authorizer invokes aforo-key-authorizer');
assert(/AllowedPattern: '\^\$\|\^\[a-z0-9\]\{10\}\$'/.test(block('AuthorizerRestApiId')), 'AuthorizerRestApiId is empty or an API id');
assert(paramDefault('AuthorizerPolicyResource') === 'method', 'Allow covers the called method by default');
assert(/AllowedValues: \[method, stage\]/.test(block('AuthorizerPolicyResource')), 'AuthorizerPolicyResource is method or stage');
assert(/AFORO_POLICY_RESOURCE: !Ref AuthorizerPolicyResource/.test(authorizer), 'authorizer function gets AFORO_POLICY_RESOURCE');
assert(/AFORO_ROUTE_SCOPES: !Ref AuthorizerRouteScopes/.test(authorizer), 'authorizer function gets AFORO_ROUTE_SCOPES');
assert(paramDefault('AuthorizerRouteScopes') === '', 'no route map unless one is given');
assert(/Condition: CreateApiGatewayAuthorizer/.test(block('KeyAuthorizerId')), 'KeyAuthorizerId output when the authorizer is created');
assert(!/\b840\b/.test(T.replace(/^\s*#.*$/gm, '').replace(/840 s once recommended/g, '')), 'no 840 s TTL anywhere');

console.log('\n2.9.0: the authorizer checks the product');
assert(paramDefault('AforoProductId') === '', 'AforoProductId is empty by default (no product check, as before)');
assert(/AFORO_PRODUCT_ID: !Ref AforoProductId\b/.test(authorizer), 'authorizer function gets AFORO_PRODUCT_ID');

console.log('\nG326 (2.8.0): the authorizer checks the token audience');
assert(paramDefault('AforoJwtAudience') === 'https://api.aforo.ai', 'AforoJwtAudience defaults to the audience Aforo\'s issuer writes');
assert(/AFORO_JWT_AUDIENCE: !Ref AforoJwtAudience\b/.test(authorizer), 'authorizer function gets AFORO_JWT_AUDIENCE');
assert(/AFORO_JWT_AUDIENCE_CHECK_DISABLED: !Ref AforoJwtAudienceCheckDisabled/.test(authorizer), 'authorizer function gets the opt-out');
assert(/AFORO_JWT_AUDIENCE_ALLOW_MISSING: !Ref AforoJwtAudienceAllowMissing/.test(authorizer), 'authorizer function gets the rollout switch');
for (const name of ['AforoJwtAudienceCheckDisabled', 'AforoJwtAudienceAllowMissing']) {
    assert(/Default: 'false'/.test(block(name)), `${name} is off by default`);
    assert(/AllowedValues: \['true', 'false'\]/.test(block(name)), `${name} is true or false`);
}

console.log('\n2.9.0: the metering proxy enforces the Aforo limit (429), off by default');
const proxyFn = block('AforoMeteringProxyFunction');
const proxyEnv = (name) => new RegExp(`^\\s+${name}: `, 'm').test(proxyFn);
assert(paramDefault('PreflightQuotaEnabled') === 'false', 'PreflightQuotaEnabled is off by default (existing stacks unchanged)');
assert(/AllowedValues: \['true', 'false'\]/.test(block('PreflightQuotaEnabled')), 'PreflightQuotaEnabled is true or false');
assert(/ProxyPreflight: !And \[!Condition DeployProxy, !Equals \[!Ref PreflightQuotaEnabled, 'true'\]\]/.test(T),
    'ProxyPreflight needs the proxy and the flag');
assert(/ProxyPreflightKms: !And \[!Condition ProxyPreflight, !Condition HasSecretsKmsKey\]/.test(T),
    'ProxyPreflightKms needs the check and a customer-managed key');
assert(/PREFLIGHT_QUOTA_ENABLED: !If \[ProxyPreflight, 'true', 'false'\]/.test(proxyFn), 'proxy gets the flag');
for (const [env, param] of [
    ['PREFLIGHT_QUOTA_URL', 'PreflightQuotaUrl'],
    ['PREFLIGHT_QUOTA_TIMEOUT_MS', 'PreflightQuotaTimeoutMs'],
    ['PREFLIGHT_QUOTA_CACHE_TTL_MS', 'PreflightQuotaCacheTtlMs'],
    ['PREFLIGHT_QUOTA_BATCH', 'PreflightQuotaBatch'],
    ['PREFLIGHT_QUOTA_FAIL_OPEN', 'PreflightQuotaFailOpen'],
    ['PREFLIGHT_QUOTA_PREPAID_FAIL_CLOSED', 'PreflightQuotaPrepaidFailClosed'],
    ['PREFLIGHT_QUOTA_BREAKER_THRESHOLD', 'PreflightQuotaBreakerThreshold'],
    ['PREFLIGHT_QUOTA_BREAKER_COOLDOWN_S', 'PreflightQuotaBreakerCooldownS'],
    ['AFORO_ENDPOINT', 'AforoEndpoint'],
    ['METRIC_MAPPINGS', 'MetricMappings'],
    ['DEFAULT_METRIC', 'DefaultMetric'],
    ['METRIC_NAME_PATTERN', 'MetricNamePattern'],
    ['MCP_METRIC', 'McpMetric'],
    ['TOKEN_METRIC', 'TokenMetric'],
    ['SESSION_METRIC', 'SessionMetric'],
    ['PRODUCT_TYPE', 'ProductType'],
]) {
    assert(new RegExp(`${env}: !Ref ${param}\\b`).test(proxyFn), `proxy ${env} comes from ${param}`);
}
assert(paramDefault('PreflightQuotaUrl') === '', 'PreflightQuotaUrl empty by default (derived from AforoEndpoint)');
assert(paramDefault('PreflightQuotaTimeoutMs') === '1000', 'timeout defaults to 1000 ms');
assert(paramDefault('PreflightQuotaCacheTtlMs') === '1000', 'ALLOW cache defaults to 1000 ms');
assert(/MaxValue: 60000/.test(block('PreflightQuotaCacheTtlMs')), 'ALLOW cache at most 60 s');
assert(paramDefault('PreflightQuotaBatch') === '10', 'a check asks for 10 calls by default');
assert(/MinValue: 1\s+MaxValue: 100$/m.test(block('PreflightQuotaBatch')), 'batch 1..100');
assert(paramDefault('PreflightQuotaFailOpen') === 'true', 'fails open by default');
assert(paramDefault('PreflightQuotaPrepaidFailClosed') === 'true', 'prepaid customers fail closed by default');
assert(paramDefault('PreflightQuotaBreakerThreshold') === '5', 'breaker after 5 failures by default');
assert(paramDefault('PreflightQuotaBreakerCooldownS') === '10', 'breaker cool-down 10 s by default');
assert(/AFORO_API_KEY_SECRET_ARN: !If \[ProxyPreflight, !Ref AforoApiKeySecretArn, !Ref AWS::NoValue\]/.test(proxyFn),
    'proxy gets the key\'s secret ARN only when the check is on');
assert(!proxyEnv('AFORO_API_KEY'), 'no plaintext key on the proxy');
assert(/- !If\s*\n\s+- ProxyPreflight\s*\n\s+- Statement:\s*\n\s+- Effect: Allow\s*\n\s+Action:\s*\n\s+- secretsmanager:GetSecretValue\s*\n\s+- secretsmanager:DescribeSecret\s*\n\s+Resource: !Ref AforoApiKeySecretArn/.test(proxyFn),
    'proxy may read exactly that secret, only when the check is on');
assert(/- !If\s*\n\s+- ProxyPreflightKms\s*\n\s+- Statement:\s*\n\s+- Effect: Allow\s*\n\s+Action: kms:Decrypt/.test(proxyFn),
    'proxy may decrypt with a customer-managed key only when the check is on');
assert(!/QUANTITY_SOURCE/.test(proxyFn), 'proxy has no QUANTITY_SOURCE (the check asks about a quantity of 1)');


console.log('\n2.9.0: several stacks per account (InstanceName), Kong-style upstream headers, AGENT_ID');
assert(paramDefault('InstanceName') === '', 'InstanceName empty by default (existing stacks keep their names)');
assert(/AllowedPattern: '\^\[a-z0-9-\]\{0,20\}\$'/.test(block('InstanceName')), 'InstanceName: lower-case, digits, hyphens, at most 20');
assert(/HasInstanceName: !Not \[!Equals \[!Ref InstanceName, ''\]\]/.test(T), 'HasInstanceName condition');
for (const [resource, key, fixed] of [
    ['AforoMeteringFunction', 'FunctionName', 'aforo-metering'],
    ['AforoMeteringProxyFunction', 'FunctionName', 'aforo-metering-proxy'],
    ['AforoKeyAuthorizerFunction', 'FunctionName', 'aforo-key-authorizer'],
    ['AforoMeteringLogGroup', 'LogGroupName', '/aforo/lambda/aforo-metering'],
    ['AforoMeteringProxyLogGroup', 'LogGroupName', '/aws/lambda/aforo-metering-proxy'],
    ['AforoKeyAuthorizerLogGroup', 'LogGroupName', '/aforo/lambda/aforo-key-authorizer'],
    ['AforoMeteringFailureQueue', 'QueueName', 'aforo-metering-failures'],
    ['AforoMeteringFailureAlarm', 'AlarmName', 'aforo-metering-failures'],
    ['AforoMeteringSubscriptionFilter', 'FilterName', 'aforo-metering-filter'],
    ['AforoMeteringProxySubscriptionFilter', 'FilterName', 'aforo-metering-proxy-filter'],
    ['AforoKeyAuthorizerApiGatewayAuthorizer', 'Name', 'aforo-key-authorizer'],
]) {
    const line = block(resource).split('\n').find((l) => l.trim().startsWith(`${key}:`)) || '';
    assert(line.includes('!If [HasInstanceName, !Sub') && line.includes('${InstanceName}') && line.trim().endsWith(`, ${fixed}]`),
        `${resource} ${key}: ${fixed} without InstanceName, suffixed with it`);
}
assert(/LogGroupName: !If \[HasInstanceName, !Sub '\/aws\/lambda\/aforo-metering-proxy-\$\{InstanceName\}'/.test(T),
    'proxy log group follows its function name (the proxy logs to /aws/lambda/<function>)');
for (const [env, param, def] of [
    ['UPSTREAM_SESSION_ID_HEADER', 'UpstreamSessionIdHeader', 'x-aforo-session-id'],
    ['UPSTREAM_TRACE_ID_HEADER', 'UpstreamTraceIdHeader', 'x-aforo-trace-id'],
    ['UPSTREAM_AGENT_ID_HEADER', 'UpstreamAgentIdHeader', 'x-aforo-agent-id'],
    ['UPSTREAM_QUANTITY_HEADER', 'UpstreamQuantityHeader', 'x-aforo-quantity'],
]) {
    assert(new RegExp(`${env}: !Ref ${param}\\b`).test(proxyFn), `proxy ${env} comes from ${param}`);
    assert(paramDefault(param) === def, `${param} defaults to ${def} (the Kong plugin's header)`);
}
assert(/AGENT_ID: !Ref AgentId\b/.test(metering), 'metering function gets AGENT_ID');
assert(/SESSION_METRIC: !Ref SessionMetric\b/.test(metering), 'metering function gets SESSION_METRIC');
assert(paramDefault('SessionMetric') === '', 'SessionMetric empty by default (no session event: existing stacks do not change)');
assert(/AGENT_ID: !Ref AgentId\b/.test(proxyFn), 'proxy gets AGENT_ID (its quota check bills like aforo-metering)');
assert(paramDefault('AgentId') === '', 'AgentId empty by default');

console.log('\n2.10.0: LLM token usage, off by default');
assert(paramDefault('LlmUsageEnabled') === 'false', 'LlmUsageEnabled is off by default (existing stacks unchanged)');
assert(/AllowedValues: \['true', 'false'\]/.test(block('LlmUsageEnabled')), 'LlmUsageEnabled is true or false');
for (const p of ['LlmUsagePaths', 'LlmTokenMetrics']) assert(paramDefault(p) === '', `${p} empty by default`);
assert(paramDefault('LlmProductType') === 'API', 'LlmProductType defaults to API (the ingestor refuses an event without a productType)');
for (const [env, param] of [['LLM_USAGE_ENABLED', 'LlmUsageEnabled'], ['LLM_USAGE_PATHS', 'LlmUsagePaths'], ['LLM_TOKEN_METRICS', 'LlmTokenMetrics']]) {
    assert(new RegExp(`${env}: !Ref ${param}\\b`).test(proxyFn), `proxy ${env} comes from ${param}`);
}
for (const [env, param] of [['LLM_TOKEN_METRICS', 'LlmTokenMetrics'], ['LLM_PRODUCT_TYPE', 'LlmProductType']]) {
    assert(new RegExp(`${env}: !Ref ${param}\\b`).test(metering), `metering function ${env} comes from ${param}`);
}
assert(!/LLM_USAGE_ENABLED/.test(metering), 'the metering function needs no switch (it reads llm from proxy records)');
assert(paramDefault('LlmTrustedResponseIdHosts') === '', 'LlmTrustedResponseIdHosts empty by default (only the providers\' own hosts are trusted)');
assert(/LLM_TRUSTED_RESPONSE_ID_HOSTS: !Ref LlmTrustedResponseIdHosts\b/.test(proxyFn), 'proxy LLM_TRUSTED_RESPONSE_ID_HOSTS comes from LlmTrustedResponseIdHosts');
assert(!/LLM_TRUSTED_RESPONSE_ID_HOSTS/.test(metering), 'the metering function needs no host list (the proxy decides and writes it in the record)');

assert(/HasAccessLogGroup: !Not \[!Equals \[!Ref ApiGatewayLogGroupName, ''\]\]/.test(T), 'HasAccessLogGroup condition');
assert(/Condition: HasAccessLogGroup/.test(block('AforoMeteringSubscriptionFilter')), 'access-log subscription only with a log group (proxy-only stacks need none)');
assert(/Condition: HasAccessLogGroup/.test(block('AforoMeteringLogPermission')), 'its invoke permission too');
assert(paramDefault('ApiGatewayLogGroupName') === '/aws/apigateway/aforo-access-logs', 'default log group unchanged');
console.log(`\n── Results: ${passed} passed, ${failed} failed ──`);
process.exit(failed > 0 ? 1 : 0);
