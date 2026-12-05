<?php

it('reads the sign', function () {
    probe('sign');
    expect((new Probe\Sign)->positive(1))->toBeTrue()->and((new Probe\Sign)->positive(0))->toBeFalse();
});
