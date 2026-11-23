<?php

declare(strict_types=1);

namespace OCA\Webmail\Controller;

use OCA\Webmail\AppInfo\Application;
use OCA\Webmail\Service\ServerConfigService;
use OCP\App\IAppManager;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IGroupManager;
use OCP\IRequest;
use OCP\IUserSession;
use OCP\Util;

class PageController extends Controller {
	public function __construct(
		IRequest $request,
		private ServerConfigService $servers,
		private IUserSession $userSession,
		private IGroupManager $groupManager,
		private IAppManager $appManager,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function index(): TemplateResponse {
		Util::addScript(Application::APP_ID, 'webmail');
		Util::addStyle(Application::APP_ID, 'webmail');

		$user = $this->userSession->getUser();
		$response = new TemplateResponse(Application::APP_ID, 'main', [
			'domains' => $this->servers->getDomains(),
			'isAdmin' => $user !== null && $this->groupManager->isAdmin($user->getUID()),
			// Intégration Gestion de projets (tâche à partir d'un message)
			'projects' => $user !== null && $this->appManager->isEnabledForUser('gestionprojets', $user),
		]);

		// The message body is rendered in a sandboxed srcdoc iframe which
		// inherits this policy: remote images are only shown when the user
		// explicitly asks for them (the sanitizer strips them otherwise).
		$csp = new ContentSecurityPolicy();
		$csp->addAllowedImageDomain('https:');
		$csp->addAllowedImageDomain('data:');
		$csp->addAllowedFrameDomain('\'self\'');
		$response->setContentSecurityPolicy($csp);
		return $response;
	}
}
