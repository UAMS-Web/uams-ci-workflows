<?php

declare(strict_types=1);

use Sample\Sign;

it('reads the sign', function () {
    expect((new Sign)->positive(1))->toBeTrue()
        ->and((new Sign)->positive(0))->toBeFalse();
});
