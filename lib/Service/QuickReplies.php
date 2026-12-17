<?php

declare(strict_types=1);

namespace OCA\Webmail\Service;

/**
 * « Réponses rapides »: short answers offered under a message, a click puts one in the reply
 * (to change before sending). The user's own list, or these by default. Pure.
 */
class QuickReplies {
	public const PREF = 'quick_replies';
	public const MAX = 8;
	public const MAX_LENGTH = 300;
	public const DEFAULTS = [
		'Merci, bien reçu.',
		'Merci, je regarde et je reviens vers vous rapidement.',
		'C\'est noté, merci.',
		'OK pour moi.',
	];

	/** @return list<string> the list kept (the defaults when none) */
	public static function decode(string $json): array {
		if ($json === '') {
			return self::DEFAULTS;
		}
		$v = json_decode($json, true);
		return is_array($v) ? self::clean($v) : self::DEFAULTS;
	}

	/** @return list<string> */
	public static function clean(array $list): array {
		$out = [];
		foreach ($list as $t) {
			$t = trim(preg_replace('/[ \t]+/', ' ', (string)(is_scalar($t) ? $t : '')) ?? '');
			if ($t === '' || in_array($t, $out, true)) {
				continue;
			}
			$out[] = mb_substr($t, 0, self::MAX_LENGTH);
		}
		return array_slice($out, 0, self::MAX);
	}

	/**
	 * What the user typed, checked.
	 * @return list<string>
	 * @throws \InvalidArgumentException 'too many', 'too long'
	 */
	public static function validate(array $list): array {
		$typed = array_values(array_filter(array_map(fn ($t) => trim((string)(is_scalar($t) ? $t : '')), $list), fn ($t) => $t !== ''));
		if (count(array_unique($typed)) > self::MAX) {
			throw new \InvalidArgumentException('too many');
		}
		foreach ($typed as $t) {
			if (mb_strlen($t) > self::MAX_LENGTH) {
				throw new \InvalidArgumentException('too long');
			}
		}
		return self::clean($typed);
	}
}
