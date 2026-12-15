package com.grupohakim.firecheck;

import com.getcapacitor.BridgeActivity;

/**
 * Sem WebChromeClient próprio, de propósito.
 *
 * Em 17/07/2026 (576596f) o app trocou o BridgeWebChromeClient do Capacitor por
 * um WebChromeClient puro que só liberava câmera/áudio. Com isso o Android
 * perdeu o resto que o Capacitor faz nesse cliente: a LOCALIZAÇÃO (o
 * onGeolocationPermissionsShowPrompt padrão nega sempre, e o ponto mostrava
 * "Permissão de localização negada" em todo Android), o pedido da permissão de
 * CÂMERA ao sistema e o seletor de arquivo. No iPhone nada disso passa por
 * aqui, por isso lá funcionava (Ragnar Burguer, 15/12/2026).
 *
 * O BridgeWebChromeClient já pede CAMERA/RECORD_AUDIO ao Android antes de
 * liberar o getUserMedia e pede ACCESS_FINE/COARSE_LOCATION antes de liberar o
 * navigator.geolocation (node_modules/@capacitor/android/.../BridgeWebChromeClient.java).
 */
public class MainActivity extends BridgeActivity {}
