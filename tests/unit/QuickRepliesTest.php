<?php

declare(strict_types=1);

namespace OCA\Webmail\Tests\Unit;

use OCA\Webmail\Service\QuickReplies;
use PHPUnit\Framework\TestCase;

class QuickRepliesTest extends TestCase {
	public function testDecode(): void {
		$this->assertSame(QuickReplies::DEFAULTS, QuickReplies::decode(''));
		$this->assertSame(QuickReplies::DEFAULTS, QuickReplies::decode('nope'));
		$this->assertSame(['Bien reçu', 'Je rappelle', '3'], QuickReplies::decode('[" Bien  reçu ","","Je rappelle","Bien reçu",3]'));
		$this->assertSame([], QuickReplies::decode('[]'));
	}

	public function testValidate(): void {
		$this->assertSame(['Oui', 'Non'], QuickReplies::validate(['Oui', ' ', 'Non', 'Oui']));
		try {
			QuickReplies::validate(array_map(fn ($i) => 'R' . $i, range(1, 9)));
			$this->fail('9 accepted');
		} catch (\InvalidArgumentException $e) {
			$this->assertSame('too many', $e->getMessage());
		}
		try {
			QuickReplies::validate([str_repeat('a', 301)]);
			$this->fail('too long accepted');
		} catch (\InvalidArgumentException $e) {
			$this->assertSame('too long', $e->getMessage());
		}
	}
}
