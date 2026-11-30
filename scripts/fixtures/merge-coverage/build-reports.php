<?php

declare(strict_types=1);

// Writes coverage reports for the merge-coverage test (UAMS-Web/uams-ci-workflows#82): the same files
// `--coverage-php` writes, built from a driver that reports fixed lines, so no PCOV or Xdebug is needed.
//
// Usage: php build-reports.php <directory> <report>=<test>[,<test>...] [...]
//
// Each argument writes `<directory>/<report>.php` holding the named tests, every one of which covers a line of
// `<directory>/Source.php`. Test names are used as given, so naming one in two reports builds the overlap the merge
// refuses.

use SebastianBergmann\CodeCoverage\CodeCoverage;
use SebastianBergmann\CodeCoverage\Data\RawCodeCoverageData;
use SebastianBergmann\CodeCoverage\Driver\Driver;
use SebastianBergmann\CodeCoverage\Filter;
use SebastianBergmann\CodeCoverage\Serialization\Serializer;

require (getenv('MERGE_COVERAGE_AUTOLOAD') ?: getcwd().'/vendor/autoload.php');

final class FixedDriver extends Driver
{
    public function name(): string
    {
        return 'Fixed';
    }

    public function version(): string
    {
        return '1.0';
    }

    public function start(): void {}

    public function stop(): RawCodeCoverageData
    {
        return RawCodeCoverageData::fromLineCoverage([]);
    }
}

$arguments = array_slice($argv, 1);
$directory = array_shift($arguments);

if ($directory === null || $arguments === []) {
    fwrite(STDERR, "Usage: php build-reports.php <directory> <report>=<test>[,<test>...] [...]\n");
    exit(2);
}

$directory = realpath($directory) ?: $directory;
$source = $directory.DIRECTORY_SEPARATOR."Source.php";
file_put_contents($source, "<?php\n\nfunction fixture(int \$x): int\n{\n    \$y = \$x + 1;\n\n    return \$y;\n}\n");

foreach ($arguments as $argument) {
    [$report, $names] = explode('=', $argument, 2);

    $filter = new Filter;
    $filter->includeFile($source);
    $coverage = new CodeCoverage(new FixedDriver, $filter);

    foreach (explode(',', $names) as $name) {
        $coverage->append(RawCodeCoverageData::fromLineCoverage([$source => [5 => 1, 7 => 1]]), $name);
    }

    (new Serializer)->serialize($directory.'/'.$report.'.php', $coverage);
}
