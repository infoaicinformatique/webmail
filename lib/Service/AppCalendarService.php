<?php

declare(strict_types=1);

namespace OCA\Webmail\Service;

use OCA\Webmail\Exception\MailException;

/**
 * The calendars that Nextcloud apps make for the user (« app-generated »), not stored as the user's own:
 * those of Gestion de projets — one per project, its tasks and milestones over their dates, with their
 * progress — shown in the Agenda of the webmail next to the other Nextcloud calendars. They are read
 * and written through the same CalDAV objects as from the Calendar app: moving a task reschedules it in
 * its project, when the user may.
 */
class AppCalendarService {
	/** the calendar providers of apps (OCA\DAV\CalDAV\Integration\ICalendarProvider) shown in the webmail */
	private const PROVIDERS = [
		'OCA\\GestionProjets\\DAV\\CalendarPlugin',
	];
	private const COMPONENTS = '{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set';
	/** progress and status of a task of Gestion de projets in its event */
	public const PROGRESS = 'X-GESTIONPROJETS-PROGRESS';
	public const STATUS = 'X-GESTIONPROJETS-STATUS';

	/** @var array<string, array<string, object>> user → calendar name → calendar */
	private array $cache = [];

	public static function key(string $name): string {
		return NcCalendarRules::PREFIX . 'app:' . $name;
	}

	public static function isKey(string $key): bool {
		return str_starts_with($key, NcCalendarRules::PREFIX . 'app:');
	}

	public static function nameOf(string $key): string {
		return substr($key, strlen(NcCalendarRules::PREFIX . 'app:'));
	}

	/**
	 * The calendars of events (not the lists of tasks) of the apps, by name.
	 *
	 * @return array<string, object> name → Sabre calendar (OCA\DAV\CalDAV\Integration\ExternalCalendar)
	 */
	public function calendars(string $userId): array {
		if (isset($this->cache[$userId])) {
			return $this->cache[$userId];
		}
		$out = [];
		foreach (self::PROVIDERS as $class) {
			if (!class_exists($class)) {
				continue;
			}
			try {
				$provider = \OCP\Server::get($class);
				foreach ($provider->fetchAllForCalendarHome('principals/users/' . $userId) as $cal) {
					$components = $cal->getProperties([])[self::COMPONENTS] ?? null;
					if (is_object($components) && method_exists($components, 'getValue') && !in_array('VEVENT', (array)$components->getValue(), true)) {
						continue;
					}
					$out[(string)$cal->getName()] = $cal;
				}
			} catch (\Throwable) {
				// an app that cannot list its calendars: left out, the Agenda still shows
			}
		}
		return $this->cache[$userId] = $out;
	}

	/** @throws MailException */
	public function find(string $userId, string $key): object {
		return $this->calendars($userId)[self::nameOf($key)] ?? throw new MailException('Agenda Nextcloud inconnu');
	}

	public static function canEdit(object $cal, string $userId): bool {
		foreach ((array)$cal->getACL() as $ace) {
			if (($ace['privilege'] ?? '') === '{DAV:}write-content' && ($ace['principal'] ?? '') === 'principals/users/' . $userId) {
				return true;
			}
		}
		return false;
	}

	/**
	 * As the webmail lists calendars.
	 *
	 * @return list<array<string, mixed>>
	 */
	public function list(string $userId): array {
		$out = [];
		foreach ($this->calendars($userId) as $name => $cal) {
			$props = $cal->getProperties([]);
			$out[] = [
				'key' => self::key($name),
				'name' => trim((string)($props['{DAV:}displayname'] ?? '')) ?: $name,
				'kind' => 'nextcloud',
				'canEdit' => self::canEdit($cal, $userId),
				'mode' => 'full',
				'color' => NcCalendarRules::color($props['{http://apple.com/ns/ical/}calendar-color'] ?? null),
				'path' => str_contains($name, '--gestionprojets--') ? 'Gestion de projets' : null,
				'shared' => false,
				'hiddenByDefault' => false,
				'app' => true,
			];
		}
		return $out;
	}

	/**
	 * The subject shown for an event of Gestion de projets: its progress after the title while not done.
	 */
	public static function subject(string $summary, ?string $progress, ?string $status): string {
		if ($progress === null || $progress === '' || in_array($status, ['done', 'cancelled'], true)) {
			return $summary;
		}
		return $summary . ' (' . (int)$progress . ' %)';
	}

	/** The title of a task from the subject shown (« Maquettes (60 %) » → « Maquettes »). */
	public static function title(string $subject): string {
		return (string)preg_replace('/\s\(\d{1,3} %\)$/u', '', $subject);
	}
}
