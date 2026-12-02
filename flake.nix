{
  description = "hotaru (蛍): Firefoxのリクエストヘッダー観測をVibe MCPに繋ぐ橋。extension + native host を1 derivationに。";

  inputs.flake-utils.url = "github:numtide/flake-utils";

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        nodejs = pkgs.nodejs_22;
      in
      {
        # 構想はrinkaと同じ: derivation 1本に extension/ と native-host/ をまとめ、
        #   - $out/share/hotaru/extension/ （about:debugging 一時読み込み用）
        #   - $out/bin/hotaru-host （launcher）
        # を出す。現状は素形として `nix build` でテストが走るに留める。
        packages.hotaru = pkgs.stdenv.mkDerivation {
          pname = "hotaru";
          version = "0.2.0";
          src = ./.;
          buildInputs = [ nodejs ];
          dontBuild = false;
          buildPhase = ''
            runHook preBuild
            export HOME="$TMP"
            ${nodejs}/bin/node --experimental-strip-types --no-warnings test/run-tests.ts
            runHook postBuild
          '';
          installPhase = ''
            mkdir -p "$out/share/hotaru"
            cp -r extension "$out/share/hotaru/extension"
            cp -r native-host "$out/share/hotaru/native-host"
            chmod +x "$out/share/hotaru/native-host/install/hotaru-host.sh"
            mkdir -p "$out/bin"
            ln -s "$out/share/hotaru/native-host/install/hotaru-host.sh" "$out/bin/hotaru-host"
          '';
        };

        defaultPackage = self.packages.${system}.hotaru;
        devShells.default = pkgs.mkShell {
          packages = [ nodejs ];
        };
      });
}
