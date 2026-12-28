<?php

declare(strict_types=1);

use Sample\Adder;

it('adds', function () {
    expect((new Adder)->add(2, 3))->toBe(5);
});
