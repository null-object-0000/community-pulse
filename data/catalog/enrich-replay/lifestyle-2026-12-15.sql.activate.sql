UPDATE taxonomy_assignments SET is_current=1
WHERE processor_version='lifestyle-localize-v1' AND is_current=0;
UPDATE taxonomy_assignments ta
JOIN taxonomy_assignments llm
  ON llm.product_id = ta.product_id
 AND llm.processor_version = 'lifestyle-localize-v1'
SET ta.is_current=0
WHERE ta.assignment_source='rule'
  AND ta.facet NOT IN ('languages');
UPDATE taxonomy_assignments SET is_current=0 WHERE product_id IN ('prd_83d00fba85df75b7f468c080','prd_f96b86caf6bb1ee40d96f370','prd_e4783eb979fd44c0c5e54f0b','prd_2af147915336080cad8d13da','prd_06fadc3595b6be01280c5f5f','prd_15400febcd059b99561bcfff','prd_be6f1dcd38b4d47be03bf265','prd_c432c9b851a1af7749a8b0dd','prd_d767a8c59a5f56dbbe2ef8a3','prd_739392747626c45cd912fa71','prd_a43c3816454e9d6adb0275f6','prd_3dc18173294b76214b2b97d8','prd_5beb3c4f5611c501d68d87e4','prd_49c0a61babcb5a49a4d97c43','prd_c389f17e767c55d546670b34','prd_cfc48d3dd3ea527f601ae18c','prd_d97a4e3fe487a88676c8d6f8','prd_3bd418fa5e90eeddf06941b5','prd_38353cf3204700ec1378bcfd','prd_864056992165214c44c28111','prd_a52adb745bee62bce6a65a6a','prd_25741a250a207ab16c2746f7','prd_d0f0c267b0589ce77f9acae7','prd_e1ae055c6487147906da98d9','prd_49ba4be7d2f8e5ebb5451415','prd_cd77d8d37fc370a9f55e48b2','prd_b077ba4bd4bdb544d4fd56ae','prd_6678ae3bf8365e3df9af56e3','prd_10ebc39bbaa74482f9d83e9b','prd_293c229f568fe8ce9a772ed5','prd_3fbc1e8977daaf1e259e263c','prd_b9ddc6e72b1a17b6cc38c1ad','prd_90379c22e177170a4d14ccb0','prd_33d160efeff5a6d51422be3c','prd_da0510120bfd434f34c1b7f1','prd_3edc12732afc5ea820aedfe2','prd_2075facd231bbfbfb5a3f209','prd_87a56180041478ac9c098208','prd_4c6d7a2e4bf618709390f34d','prd_6cca68eced16a005a7615c49','prd_d6879a6af91391f45e4d1ac0','prd_e163674108f2f6020dd4b1b1','prd_41d3a1c3fc0744df08b7c34d','prd_2f0114cad8dfa49c5bb7fb4d','prd_4fcaaa82cbe8c8c7025227a7','prd_5f76f39eb6413d9cffbbad7a','prd_964ab5e9551b3acb28858de7','prd_8f4137051372a98c1764f4b6','prd_7895035fa4681a43d2f5dd2f','prd_f75ef5f3688893997f718ba7','prd_c53c420b24111ade678a3971','prd_e2522b1da1092e063c58430a','prd_1a4f81fb90194c68578dbef8','prd_a96144bad8ea07ddb6e4b596','prd_55ff4065cfc1f6d54f3aae68','prd_398a0ad75c8ecd33734d3a6b','prd_bda20156d11f9cf887cf176d','prd_331556f3db1fc30a4e638fc6','prd_a432e95b4304b91a9b8424ad','prd_30f025abe07eb8e96cc49acf','prd_ebcaacd1242bfbd0d076e433','prd_24cf545950cbab2f798d7639','prd_edfb04872bb5b84a9132a394','prd_b8d0da823db0103e5f2b7738','prd_814c09f89c75bbecb02d3a82','prd_f58198d3e4cbe0fadb36b926','prd_fc0941d6e050b6698fbf8ea2','prd_7bfacf9338c5d311c86cd465','prd_650802939bd845843b0b5a1a') AND assignment_source IN ('rule','llm') AND facet <> 'languages' AND is_current=1 AND processor_version<>'lifestyle-localize-v1';
UPDATE product_content pc

SET pc.is_current = 1
WHERE pc.content_source = 'llm:lifestyle-localize-v1' AND pc.is_current = 0 ;
UPDATE product_content pc
JOIN product_content win
  ON win.product_id = pc.product_id
 AND win.locale = pc.locale
 AND win.is_current = 1
 AND win.content_source = 'llm:lifestyle-localize-v1'
SET pc.is_current = 0
WHERE pc.content_source <> 'llm:lifestyle-localize-v1' AND pc.is_current = 1;
