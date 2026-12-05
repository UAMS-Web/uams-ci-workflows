<?php

it('adds', function () {
    probe('adder');
    expect((new Probe\Adder)->add(2, 3))->toBe(5);
});
