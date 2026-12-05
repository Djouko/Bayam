<?php
/**
 * Plugin Name: BAYAM, clé de l'application
 * Description: La clé WooCommerce embarquée dans l'application mobile ne donne que la lecture du catalogue. Les données
 * personnelles (compte, commandes, notes de commande, avis par adresse) ne sortent que pour la personne connectée
 * elle-même, reconnue par son cookie de session (en-tête User-Cookie, comme l'extension MStore API). Toute écriture
 * par la clé est refusée. Les adresses électroniques des auteurs d'avis et les notes internes ne sortent jamais.
 * Raison : une clé dans une application se lit dans le fichier publié ; elle doit donc être sans valeur pour un tiers.
 */

defined('ABSPATH') || exit;

final class Bayam_Cle_Application
{
    /** Ressources jamais lisibles par la clé, même par la personne connectée (passent par MStore API et son jeton). */
    private const INTERDITES = ['#^/wc/v\d/(reports|system_status|webhooks|settings|refunds|taxes/classes)(/|$)#'];

    private const AVIS = '#^/wc/v\d/products/(\d+/)?reviews(/|$)#';

    private const NOTES = '#^/wc/v\d/orders/\d+/notes(/|$)#';

    public static function init(): void
    {
        add_filter('rest_pre_dispatch', [self::class, 'controler'], 5, 3);
        add_filter('rest_post_dispatch', [self::class, 'nettoyer'], 10, 3);
    }

    /** Requête authentifiée par une clé de l'API WooCommerce (paramètre, OAuth ou authentification de base). */
    public static function par_cle(WP_REST_Request $r): bool
    {
        return (string) $r->get_param('consumer_key') !== '' || (string) $r->get_param('oauth_consumer_key') !== ''
            || str_starts_with((string) ($_SERVER['PHP_AUTH_USER'] ?? ''), 'ck_');
    }

    /** Personne connectée d'après son cookie de session (0 si absent ou expiré). */
    public static function personne(WP_REST_Request $r): int
    {
        $cookie = (string) $r->get_header('User-Cookie');
        if ($cookie === '') {
            return 0;
        }
        $cookie = function_exists('get_header_user_cookie') ? (string) get_header_user_cookie($cookie) : $cookie;
        return (int) wp_validate_auth_cookie($cookie, 'logged_in');
    }

    /** @return mixed Résultat inchangé, ou erreur 403 si la clé sort de son rôle. */
    public static function controler($resultat, $serveur, WP_REST_Request $r)
    {
        $route = $r->get_route();
        if ($resultat !== null || !preg_match('#^/wc/v\d/#', $route) || str_contains($route, '/flutter/') || !self::par_cle($r)) {
            return $resultat;
        }
        $refus = static fn (string $raison) => new WP_Error('bayam_cle_application', $raison, ['status' => 403]);
        if ($r->get_method() !== 'GET') {
            return $refus("La clé de l'application ne permet que la lecture.");
        }
        foreach (self::INTERDITES as $motif) {
            if (preg_match($motif, $route)) {
                return $refus('Ressource réservée.');
            }
        }
        $moi = self::personne($r);
        if (preg_match('#^/wc/v\d/customers(/(\d+))?(/|$)#', $route, $m)) {
            return isset($m[2]) && $moi > 0 && (int) $m[2] === $moi ? $resultat : $refus('Seul votre propre compte est lisible.');
        }
        if (preg_match('#^/wc/v\d/orders/(\d+)#', $route, $m)) {
            $commande = wc_get_order((int) $m[1]);
            return $commande && $moi > 0 && (int) $commande->get_customer_id() === $moi ? $resultat : $refus('Seules vos propres commandes sont lisibles.');
        }
        if (preg_match('#^/wc/v\d/orders/?$#', $route)) {
            return $moi > 0 && (int) $r->get_param('customer') === $moi ? $resultat : $refus('Seules vos propres commandes sont lisibles.');
        }
        if (preg_match('#^/wc/v\d/coupons/?$#', $route) && (string) $r->get_param('code') === '') {
            return $refus('Un code promo précis est exigé.');
        }
        if (preg_match(self::AVIS, $route) && !self::avis_permis($r, $moi)) {
            return $refus('Seuls vos propres avis sont lisibles par adresse ou en attente.');
        }
        return $resultat;
    }

    /**
     * Avis publiés : lisibles par tous. Recherche par adresse électronique ou avis non publiés : seulement les siens,
     * sinon n'importe qui listerait les avis (et donc l'activité) d'une adresse connue.
     */
    private static function avis_permis(WP_REST_Request $r, int $moi): bool
    {
        $adresse = $r->get_param('reviewer_email');
        $statut = $r->get_param('status');
        if (!is_scalar($adresse ?? '') || !is_scalar($statut ?? '')) {
            return false;
        }
        if ((string) $adresse === '') {
            return in_array((string) $statut, ['', 'approved'], true);
        }
        $personne = $moi > 0 ? get_userdata($moi) : false;
        return $personne && strcasecmp($personne->user_email, (string) $adresse) === 0;
    }

    /** Champs jamais renvoyés : réglages des moyens de paiement, adresses des auteurs d'avis, notes internes. */
    public static function nettoyer($reponse, $serveur, WP_REST_Request $r)
    {
        if (!($reponse instanceof WP_REST_Response) || $reponse->get_status() >= 300) {
            return $reponse;
        }
        $route = $r->get_route();
        // Avis de boutique (MStore API, sans clé) : publics, donc sans l'adresse de leurs auteurs.
        if (str_starts_with($route, '/api/flutter_multi_vendor/get-reviews')) {
            $reponse->set_data(self::sans($reponse->get_data(), ['author_email']));
            return $reponse;
        }
        if (!self::par_cle($r)) {
            return $reponse;
        }
        if (preg_match('#^/wc/v\d/payment_gateways#', $route)) {
            $reponse->set_data(self::sans($reponse->get_data(), ['settings', 'connection_url', 'needs_setup', 'post_install_scripts']));
        } elseif (preg_match(self::AVIS, $route) && (string) $r->get_param('reviewer_email') === '') {
            // Les liens Gravatar contiennent l'empreinte de l'adresse : retrouvable pour les adresses courantes.
            $reponse->set_data(self::sans($reponse->get_data(), ['reviewer_email', 'reviewer_avatar_urls']));
        } elseif (preg_match(self::NOTES, $route)) {
            return self::notes_client($reponse);
        }
        return $reponse;
    }

    /** Retire des champs à toute profondeur (objet seul, liste, objets de la base). */
    private static function sans(mixed $donnees, array $champs): mixed
    {
        if (is_object($donnees)) {
            $donnees = get_object_vars($donnees);
        }
        if (!is_array($donnees)) {
            return $donnees;
        }
        $donnees = array_diff_key($donnees, array_flip($champs));
        return array_map(static fn ($valeur) => self::sans($valeur, $champs), $donnees);
    }

    /** Notes de commande : seules celles écrites pour le client sortent (les notes internes restent à la boutique). */
    private static function notes_client(WP_REST_Response $reponse): WP_REST_Response
    {
        $donnees = $reponse->get_data();
        if (!is_array($donnees)) {
            return $reponse;
        }
        if (array_is_list($donnees)) {
            $reponse->set_data(array_values(array_filter($donnees, static fn ($note) => !empty($note['customer_note']))));
            return $reponse;
        }
        return empty($donnees['customer_note'])
            ? new WP_REST_Response(['code' => 'bayam_cle_application', 'message' => 'Note réservée à la boutique.', 'data' => ['status' => 403]], 403)
            : $reponse;
    }
}

Bayam_Cle_Application::init();
