<?php

declare(strict_types=1);

namespace OCA\Webmail\Tests\unit;

use OCA\Webmail\Service\AppCalendarService;
use OCA\Webmail\Service\NcCalendarRules;
use PHPUnit\Framework\TestCase;

class AppCalendarServiceTest extends TestCase {
	public function testKeys(): void {
		$key = AppCalendarService::key('app-generated--gestionprojets--project-1');
		$this->assertSame('nc:app:app-generated--gestionprojets--project-1', $key);
		$this->assertTrue(AppCalendarService::isKey($key));
		// still a Nextcloud calendar for the controllers, but not one of the database
		$this->assertTrue(NcCalendarRules::isKey($key));
		$this->assertNull(NcCalendarRules::calendarId($key));
		$this->assertFalse(AppCalendarService::isKey('nc:12'));
		$this->assertSame('app-generated--gestionprojets--project-1', AppCalendarService::nameOf($key));
	}

	public function testProgressInSubject(): void {
		$this->assertSame('Maquettes (60 %)', AppCalendarService::subject('Maquettes', '60', 'in_progress'));
		$this->assertSame('✔ Maquettes', AppCalendarService::subject('✔ Maquettes', '100', 'done'));
		$this->assertSame('◆ Go', AppCalendarService::subject('◆ Go', null, 'todo'));
		$this->assertSame('Réunion', AppCalendarService::subject('Réunion', null, null));
	}

	public function testTitleWithoutProgress(): void {
		$this->assertSame('Maquettes', AppCalendarService::title('Maquettes (60 %)'));
		$this->assertSame('Lot (2) à livrer', AppCalendarService::title('Lot (2) à livrer'));
	}
}
