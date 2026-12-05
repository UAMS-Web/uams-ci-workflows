<?php

function probe(string $test): void
{
    $env = array_values(array_filter(array_keys(getenv()), fn ($k) => str_contains($k, 'PEST') || str_contains($k, 'MUTAT')));
    sort($env);
    file_put_contents('/tmp/ini-probe.log', sprintf(
        "%s zend.assertions=%s pcre.jit=%s worker=%s mutant=%s env=%s\n",
        $test,
        ini_get('zend.assertions'),
        ini_get('pcre.jit'),
        getenv('TEST_TOKEN') === false ? 'no' : 'yes',
        preg_match('/mutat/i', implode(' ', $_SERVER['argv'] ?? []).implode(' ', $env)) ? 'yes' : 'no',
        implode(',', $env),
    ), FILE_APPEND | LOCK_EX);
}
