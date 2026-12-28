<?php

declare(strict_types=1);

// Stands for a suite that needs a host application the root Pest does not load.
use Host\Application\TestCase;

class HostTest extends TestCase
{
    public function test_host_boots(): void
    {
        $this->assertTrue(true);
    }
}
