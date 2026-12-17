<?php

declare(strict_types=1);

namespace OCA\Webmail\Controller;

use OCA\Webmail\AppInfo\Application;
use OCA\Webmail\Exception\MailException;
use OCA\Webmail\Service\QuickReplies;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Response;
use OCP\IConfig;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

/** The user's own choices kept by the server (all their devices): the theme, the quick replies. */
class PreferencesController extends Controller {
	use ErrorHandling;

	/** '' as Nextcloud (the user's theme of Nextcloud, or that of the device), light, dark */
	public const THEMES = ['', 'light', 'dark'];
	public const THEME = 'theme';

	public function __construct(
		IRequest $request,
		private IConfig $config,
		private LoggerInterface $logger,
		private ?string $userId,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	protected function logger(): LoggerInterface {
		return $this->logger;
	}

	#[NoAdminRequired]
	public function theme(string $theme = ''): Response {
		return $this->handle(function () use ($theme) {
			if (!in_array($theme, self::THEMES, true)) {
				throw new MailException('Thème inconnu');
			}
			if ($theme === '') {
				$this->config->deleteUserValue((string)$this->userId, Application::APP_ID, self::THEME);
			} else {
				$this->config->setUserValue((string)$this->userId, Application::APP_ID, self::THEME, $theme);
			}
			return ['theme' => $theme];
		});
	}

	/**
	 * « Réponses rapides »: the whole list (empty: back to the defaults).
	 * @param list<string> $replies
	 */
	#[NoAdminRequired]
	public function quickReplies(array $replies = []): Response {
		return $this->handle(function () use ($replies) {
			try {
				$list = QuickReplies::validate(array_values($replies));
			} catch (\InvalidArgumentException $e) {
				throw $e->getMessage() === 'too many'
					? new MailException('Trop de réponses rapides (%s au plus)', [QuickReplies::MAX])
					: new MailException('Réponse rapide trop longue (%s caractères au plus)', [QuickReplies::MAX_LENGTH]);
			}
			if ($list === [] || $list === QuickReplies::DEFAULTS) {
				$this->config->deleteUserValue((string)$this->userId, Application::APP_ID, QuickReplies::PREF);
				return ['replies' => QuickReplies::DEFAULTS];
			}
			$this->config->setUserValue((string)$this->userId, Application::APP_ID, QuickReplies::PREF, (string)json_encode($list));
			return ['replies' => $list];
		});
	}
}
